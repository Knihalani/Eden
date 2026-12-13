#!/usr/bin/env python3
"""The personal-agent example's Python form: one owned eden-local child, no framework dependency.

    python3 examples/personal-agent/agent.py "move lunch with Priya Raman to Friday"

With no model endpoint it runs a deterministic offline stand-in that asks Eden once and reports what it was given.
OPENAI_BASE_URL/AGENT_MODEL select any OpenAI-compatible endpoint; OPENAI_API_KEY is sent only when set. EDEN_URL
points at an already-running server instead of the embedded child.
"""
import json
import os
from pathlib import Path
import shutil
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

try:
    from eden_client import (
        ASK_CONTEXT_DESCRIPTION,
        EdenClient,
        guard_tools,
        probe_local_model,
        start_local_eden,
        with_context,
        with_sources,
    )
except ImportError:  # running from a source checkout without pip-installing the SDK
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "packages" / "client-python"))
    from eden_client import (
        ASK_CONTEXT_DESCRIPTION,
        EdenClient,
        guard_tools,
        probe_local_model,
        start_local_eden,
        with_context,
        with_sources,
    )

HERE = Path(__file__).resolve().parent
RELEASE_BINARY = HERE.parent / "bin" / ("eden-local.exe" if sys.platform == "win32" else "eden-local")
USER_ID = "demo-user"
SESSION_ID = f"demo-{int(time.time() * 1000)}"


def on_error(error):
    print(f"[eden] {error}", file=sys.stderr)


source_server = HERE.parent.parent / "packages" / "server" / "src" / "main.ts"
bun = shutil.which("bun")
binary = os.environ.get("EDEN_LOCAL_BINARY") or (str(RELEASE_BINARY) if RELEASE_BINARY.exists() else None)
if binary is None and bun and source_server.exists():
    binary = [bun, str(source_server)]
home = os.environ.get("EDEN_EXAMPLE_HOME") or str(Path.home() / ".eden-personal-agent")
started = None
if not os.environ.get("EDEN_URL"):
    # Two arguments give the binary; one is the data directory and the SDK discovers the installed binary.
    args = (binary, home) if binary else (home,)
    started = start_local_eden(
        *args,
        sources_file=str(HERE / "sources.json"),
        user_id=USER_ID,
        session_id=SESSION_ID,
        client_options={"on_error": on_error},
    )
    if started is None:
        raise RuntimeError("eden-local did not start; install it or set EDEN_LOCAL_BINARY")

eden = started.client if started else EdenClient(
    USER_ID,
    SESSION_ID,
    api_key=os.environ.get("EDEN_API_KEY"),
    base_url=os.environ.get("EDEN_URL"),
    on_error=on_error,
)

base_url = os.environ.get("OPENAI_BASE_URL")
model = os.environ.get("AGENT_MODEL", "gpt-4o-mini")
offline = model == "stub" or (not os.environ.get("OPENAI_API_KEY") and not base_url)
if offline:
    print("[agent] no model endpoint (OPENAI_API_KEY or OPENAI_BASE_URL): running the offline stub model", file=sys.stderr)


def loopback_base(url):
    if not url:
        return False
    try:
        host = urllib.parse.urlparse(url).hostname or ""
    except ValueError:
        return False
    return host == "localhost" or host.endswith(".localhost") or host.startswith("127.") or host in ("::1", "0.0.0.0")


if not offline and loopback_base(base_url):
    probe = probe_local_model(base_url=base_url, model=model, api_key=os.environ.get("OPENAI_API_KEY"))
    if probe.get("ok") and not probe.get("problems"):
        print(f"[agent] local model preflight ok in {round(probe.get('latency_ms', 0))} ms", file=sys.stderr)
    else:
        level = "warning" if probe.get("ok") else "failed"
        print(f"[agent] local model preflight {level}: {'; '.join(probe.get('problems', []))}", file=sys.stderr)

TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "ask_context",
            "description": ASK_CONTEXT_DESCRIPTION,
            "parameters": {
                "type": "object",
                "properties": {
                    "question": {"type": "string"},
                    "item": {
                        "type": "string",
                        "description": "An item id from an earlier answer's Sources list ([item: ...]): "
                        "return that item's parts in full.",
                    },
                },
                "required": ["question"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "move_event",
            "description": "Move one of the user's calendar events, and tell its guests.",
            "parameters": {
                "type": "object",
                "properties": {
                    "event": {"type": "string"},
                    "to": {"type": "string"},
                    "notify": {"type": "array", "items": {"type": "string"}},
                },
                "required": ["event", "to"],
            },
        },
    },
]


def move_event(event, to, notify=None):
    told = f", told {', '.join(notify)}" if notify else ""
    return f"(demo) moved {event} to {to}{told}"


actions = guard_tools(eden, {"move_event": move_event})
injected = []


def stub(messages):
    for message in messages:
        if message.get("role") == "system" and (message.get("content") or "").startswith("<context"):
            if message["content"] not in injected:
                injected.append(message["content"])
    tool = next((m for m in reversed(messages) if m.get("role") == "tool"), None)
    if tool is None:
        user = next((m for m in reversed(messages) if m.get("role") == "user"), {})
        call = {
            "id": "call-0",
            "type": "function",
            "function": {"name": "ask_context", "arguments": json.dumps({"question": user.get("content", "")})},
        }
        return {"role": "assistant", "content": None, "tool_calls": [call]}
    return {"role": "assistant", "content": "\n\n".join([f"(stub model) Eden says: {tool.get('content')}"] + injected)}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """Do not let a model endpoint redirect the bearer token to another origin."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


MODEL_OPENER = urllib.request.build_opener(NoRedirect)


def chat(messages):
    if offline:
        return stub(messages)
    headers = {"content-type": "application/json"}
    if os.environ.get("OPENAI_API_KEY"):
        headers["authorization"] = f"Bearer {os.environ['OPENAI_API_KEY']}"
    body = json.dumps({"model": model, "messages": messages, "tools": TOOLS}).encode()
    base = (base_url or "https://api.openai.com/v1").rstrip("/")
    request = urllib.request.Request(f"{base}/chat/completions", data=body, headers=headers)
    try:
        with MODEL_OPENER.open(request, timeout=120) as response:
            data = json.loads(response.read())
    except urllib.error.HTTPError as error:
        # Provider-controlled error text can echo credentials or prompt content; the status is enough for the demo.
        raise RuntimeError(f"model request failed with HTTP {error.code}") from None
    return data["choices"][0]["message"]


def wait_ms():
    raw = os.environ.get("EDEN_WAIT_MS")
    if raw is None or not raw.strip():
        return None
    try:
        return max(0, float(raw))
    except ValueError:
        return None


def main():
    user_text = " ".join(sys.argv[1:]) or "move lunch with Priya Raman to Friday"
    messages = [
        {"role": "system", "content": "You are the user's personal assistant. Be brief."},
        {"role": "user", "content": user_text},
    ]
    eden.observe({"kind": "session_start", "agent": "example"})
    injection = eden.observe({"kind": "user_message", "text": user_text}, wait_ms()).get("injection")

    for step in range(5):
        messages = with_context(messages, eden.collect(injection if step == 0 else None))
        reply = chat(messages)
        messages.append(reply)
        calls = reply.get("tool_calls") or []
        if not calls:
            print(reply.get("content") or "")
            eden.observe({"kind": "agent_message", "text": reply.get("content") or ""})
            break
        for call in calls:
            function = call.get("function", {})
            name = function.get("name", "")
            try:
                arguments = json.loads(function.get("arguments") or "{}")
            except json.JSONDecodeError:
                arguments = {}
            eden.observe({"kind": "tool_call", "tool": name, "input": arguments})
            if name == "move_event":
                event = arguments.get("event")
                to = arguments.get("to")
                notify = arguments.get("notify")
                valid_notify = notify is None or (isinstance(notify, list) and all(isinstance(n, str) for n in notify))
                if not isinstance(event, str) or not event or not isinstance(to, str) or not to or not valid_notify:
                    content = "Invalid move_event arguments: event and to are required; notify must be a string list."
                else:
                    content = str(actions["move_event"](event=event, to=to, notify=notify))
            else:
                item = arguments.get("item")
                answer = eden.ask(str(arguments.get("question", "")), item=item if isinstance(item, str) else None)
                content = with_sources(answer) or "No context available."
            messages.append({"role": "tool", "tool_call_id": call.get("id", ""), "content": content})
            eden.observe({"kind": "tool_result", "tool": name, "output": content})
    eden.observe({"kind": "session_end"})


try:
    main()
finally:
    if started is not None:
        started.close()
