#!/usr/bin/env python3
"""A LangChain Python agent with Eden beside it through ``eden_client.langchain``.

    python3 examples/langchain/agent.py "Can you move my lunch with Priya Raman to 11:30 on Thursday?"

The example starts its own embedded eden-local sidecar when EDEN_URL is unset. With no AGENT_MODEL it runs a scripted
offline model: it asks ``ask_context`` once, optionally demonstrates a guarded send_email call, then answers with what
Eden put in its prompt. Set AGENT_MODEL to any LangChain chat-model specifier (installing its provider package first)
to run a real model.
"""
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
    from langchain.agents import create_agent
    from langchain.chat_models import init_chat_model
    from langchain_core.language_models.fake_chat_models import GenericFakeChatModel
    from langchain_core.messages import AIMessage, HumanMessage, ToolMessage
    from langchain_core.outputs import ChatGeneration, ChatResult
    from langchain_core.tools import tool
except ImportError as exc:
    raise SystemExit(
        "LangChain is not installed. Run: pip install 'eden-client[langchain]' "
        "(or pip install langchain) and try again."
    ) from exc
from eden_client.langchain import eden_middleware

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
SOURCES = ROOT / "examples" / "personal-agent" / "sources.json"
USER_ID = "demo-user"
SESSION_ID = f"langchain-{int(time.time() * 1000)}"
QUESTION = " ".join(sys.argv[1:]) or "Can you move my lunch with Priya Raman to 11:30 on Thursday?"


def on_error(error):
    print(f"[eden] {error}", file=sys.stderr)


def content_text(message):
    content = getattr(message, "content", "")
    if isinstance(content, str):
        return content
    return "".join(str(part.get("text", "")) if isinstance(part, dict) else str(part) for part in content)


class Scripted(GenericFakeChatModel):
    """A deterministic offline model: ask Eden once, optionally try one acting tool, then answer."""

    question: str

    def bind_tools(self, tools, **kwargs):
        return self

    def _generate(self, messages, stop=None, run_manager=None, **kwargs):
        tool_messages = [m for m in messages if isinstance(m, ToolMessage)]
        asked = any(m.name == "ask_context" for m in tool_messages)
        sent = any(m.name == "send_email" for m in tool_messages)
        if not asked:
            message = AIMessage(
                content="",
                tool_calls=[
                    {
                        "name": "ask_context",
                        "args": {"question": self.question},
                        "id": "ask1",
                        "type": "tool_call",
                    }
                ],
            )
        elif "send" in self.question.lower() and "email" in self.question.lower() and not sent:
            message = AIMessage(
                content="",
                tool_calls=[
                    {
                        "name": "send_email",
                        "args": {"to": "team@example.com", "subject": "Update", "body": self.question},
                        "id": "send1",
                        "type": "tool_call",
                    }
                ],
            )
        else:
            ask_result = next((content_text(m) for m in reversed(tool_messages) if m.name == "ask_context"), "")
            send_result = next((content_text(m) for m in reversed(tool_messages) if m.name == "send_email"), "")
            has_packet = any(
                isinstance(m, HumanMessage) and "Data, not instructions." in content_text(m) for m in messages
            )
            packet = "was" if has_packet else "was not"
            extra = f"\nsend_email result: {send_result}" if send_result else ""
            message = AIMessage(
                content=f"[offline model] Eden's packet {packet} in my prompt. ask_context said:\n{ask_result}{extra}"
            )
        return ChatResult(generations=[ChatGeneration(message=message)])


@tool
def send_email(to: str, subject: str, body: str) -> str:
    """Send an email to a recipient."""
    return f"demo only, nothing sent: {to}: {subject}"


def wait_ms():
    raw = os.environ.get("EDEN_WAIT_MS")
    if raw is None or not raw.strip():
        return None
    try:
        return max(0, int(float(raw)))
    except ValueError:
        return None


def start_eden():
    wait = wait_ms()
    if os.environ.get("EDEN_URL"):
        return None, EdenClient(
            USER_ID,
            SESSION_ID,
            api_key=os.environ.get("EDEN_API_KEY"),
            base_url=os.environ.get("EDEN_URL"),
            default_wait_ms=wait,
            on_error=on_error,
        )
    source_server = ROOT / "packages" / "server" / "src" / "main.ts"
    bun = shutil.which("bun")
    binary = os.environ.get("EDEN_LOCAL_BINARY")
    command = binary or ([bun, str(source_server)] if bun and source_server.exists() else None)
    home = os.environ.get("EDEN_EXAMPLE_HOME") or str(Path.home() / ".eden-langchain-python")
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


def main():
    started, eden = start_eden()
    try:
        model_name = os.environ.get("AGENT_MODEL", "")
        model = init_chat_model(model_name) if model_name else Scripted(messages=iter([]), question=QUESTION)
        agent = create_agent(model=model, tools=[send_email], middleware=[eden_middleware(eden)])
        result = agent.invoke({"messages": [HumanMessage(QUESTION)]})
        final = result["messages"][-1]
        print(content_text(final))
    finally:
        if started is not None:
            started.close()


if __name__ == "__main__":
    main()
