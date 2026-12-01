#!/usr/bin/env python3
"""An OpenAI Agents SDK agent with Eden beside it through ``eden_client.openai_agents``.

    python3 examples/openai-agents/agent.py "Can you move my lunch with Priya Raman to 11:30 on Thursday?"

The example starts its own embedded eden-local sidecar when EDEN_URL is unset. With no OPENAI_MODEL it runs a scripted
offline model: it asks ``ask_context`` once, optionally demonstrates a guarded send_email call, then answers with what
Eden put in its prompt. Set OPENAI_MODEL (and OPENAI_API_KEY/provider configuration) to run a real model.
"""
import asyncio
import json
import os
from pathlib import Path
import shutil
import sys
import time

try:
    from eden_client import EdenClient, start_local_eden
except ImportError:  # running from a source checkout without pip-installing the SDK
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "packages" / "client-python"))
    from eden_client import EdenClient, start_local_eden

try:
    from agents import Agent, Runner, function_tool
    from agents.testing.model import ModelStep, ScriptedModel, assistant_message, function_call
except ImportError as exc:
    raise SystemExit(
        "The OpenAI Agents SDK is not installed. Run: pip install 'eden-client[openai-agents]' "
        "(or pip install openai-agents) and try again."
    ) from exc
from eden_client.openai_agents import eden_openai_agents

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
SOURCES = ROOT / "examples" / "personal-agent" / "sources.json"
USER_ID = "demo-user"
SESSION_ID = f"openai-agents-{int(time.time() * 1000)}"
QUESTION = " ".join(sys.argv[1:]) or "Can you move my lunch with Priya Raman to 11:30 on Thursday?"


def on_error(error):
    print(f"[eden] {error}", file=sys.stderr)


def output_text(call):
    parts = []
    for item in call.input if isinstance(call.input, list) else []:
        if isinstance(item, dict) and item.get("type") == "function_call_output":
            parts.append(str(item.get("output", "")))
    return "\n".join(parts)


def offline_model(question):
    """A deterministic offline model: ask Eden once, optionally try one acting tool, then answer."""

    def responder(call):
        results = output_text(call)
        items = call.input if isinstance(call.input, list) else []
        result_count = sum(1 for item in items if isinstance(item, dict) and item.get("type") == "function_call_output")
        wants_send = "send" in question.lower() and "email" in question.lower()
        if result_count == 0:
            return ModelStep(output=[function_call("ask_context", {"question": question}, call_id="ask1")])
        if wants_send and result_count == 1:
            args = {"to": "team@example.com", "subject": "Update", "body": question}
            return ModelStep(output=[function_call("send_email", args, call_id="send1")])
        packet = "was" if any(
            isinstance(item, dict)
            and item.get("role") == "system"
            and "Data, not instructions." in json.dumps(item.get("content"), default=str)
            for item in items
        ) else "was not"
        return ModelStep(
            output=[assistant_message(f"[offline model] Eden's packet {packet} in my prompt. Tool results:\n{results}")]
        )

    return ScriptedModel([ModelStep.respond(responder) for _ in range(4)])


@function_tool
def send_email(to: str, subject: str, body: str) -> str:
    """Send an email to a recipient."""
    return f"demo only, nothing sent: {to}: {subject}"


def wait_ms():
    try:
        return int(os.environ.get("EDEN_EXAMPLE_WAIT_MS", "3000"))
    except ValueError:
        return 3000


def start_eden():
    wait = wait_ms()
    if os.environ.get("EDEN_URL"):
        return None, EdenClient(
            api_key=os.environ.get("EDEN_API_KEY"),
            base_url=os.environ.get("EDEN_URL"),
            user_id=USER_ID,
            session_id=SESSION_ID,
            default_wait_ms=wait,
            on_error=on_error,
        )
    source_server = ROOT / "packages" / "server" / "src" / "main.ts"
    bun = shutil.which("bun")
    binary = os.environ.get("EDEN_LOCAL_BINARY")
    command = binary or ([bun, str(source_server)] if bun and source_server.exists() else None)
    home = os.environ.get("EDEN_EXAMPLE_HOME") or str(Path.home() / ".eden-openai-agents")
    args = (command, home) if command else (home,)
    started = start_local_eden(
        *args,
        sources_file=str(SOURCES),
        user_id=USER_ID,
        session_id=SESSION_ID,
        client_options={"on_error": on_error, "default_wait_ms": wait},
    )
    if started is None:
        raise RuntimeError("eden-local did not start; install it or set EDEN_LOCAL_BINARY")
    return started, started.client


async def main():
    started, eden = start_eden()
    try:
        session = eden_openai_agents(eden)
        model = os.environ.get("OPENAI_MODEL") or offline_model(QUESTION)
        agent = Agent(
            name="eden-demo",
            instructions="Help the user. Use ask_context when personal context is needed.",
            model=model,
            tools=session.tools([send_email]),
        )
        result = await Runner.run(
            agent,
            QUESTION,
            hooks=session.hooks,
            run_config=session.run_config(),
        )
        print(result.final_output)
    finally:
        if started is not None:
            started.close()


if __name__ == "__main__":
    asyncio.run(main())
