"""Eden in a LangChain Python agent (``create_agent`` middleware).

    from eden_client import EdenClient, eden_id
    from eden_client.langchain import eden_middleware

    eden = EdenClient(user_id=eden_id(user.id), session_id=eden_id(chat.id), api_key=key)
    agent = create_agent(model, tools=[send_email], middleware=[eden_middleware(eden)])

The middleware reports human/assistant/tool messages once, injects Eden packets before each model call and keeps
those packets in place, registers ``ask_context`` with Eden's own description, and checks acting tool calls before
they run. On a finding the tool is held and ``held_result`` becomes its result; repeating the same call proceeds
under the server's party-check contract. ``session_start`` is reported when the middleware is created. Eden remains
fail-open: client failures mean no context or ``proceed``, never an exception in the agent loop.

``langchain`` is an optional integration dependency: applications using LangChain already install it; the base
``eden-client`` package stays standard-library-only. An ``AsyncEden`` may be passed, but the adapter uses its wrapped
synchronous client in worker threads so both sync and async hooks share exactly one ordering and dedupe state.
"""

from __future__ import annotations

import asyncio
import hashlib
import re
from typing import Any, Dict, Iterable, List, Optional, Set

from . import ASK_CONTEXT_DESCRIPTION, held_result, with_sources

MAX_SEEN = 4_000
MAX_KEPT_BYTES = 64_000
ASK_TOOL = "ask_context"
# The Hermes adapter's acting-verb default: a read-only tool gains nothing from a party check and would send its
# arguments to Eden for nothing. Camel-case is split through the separator/adjacent-capital shape these names use.
ACTING = re.compile(
    r"(?:^|[_\-.])(send|reply|forward|share|invite|invites|book|schedule|pay|transfer|grant|post|purchase|order"
    r"|create|update|add|respond|deploy)(?=$|[_\-.])",
    re.I,
)


def _text_of(message: Any) -> str:
    """The message's text blocks, as LangChain's ``BaseMessage.text`` joins them."""
    try:
        text = getattr(message, "text", "")
        if isinstance(text, str):
            return text
    except Exception:  # noqa: BLE001 - an odd message is no reason to break the model call
        pass
    content = getattr(message, "content", "")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(
            block if isinstance(block, str) else str(block.get("text", ""))
            for block in content
            if isinstance(block, str) or (isinstance(block, dict) and block.get("type") == "text")
        )
    return ""


def _type_of(message: Any) -> str:
    return str(getattr(message, "type", "") or "")


def _key_of(message: Any) -> str:
    ids = ""
    if _type_of(message) == "ai":
        ids = ",".join(str(c.get("id") or "") for c in (getattr(message, "tool_calls", None) or []) if isinstance(c, dict))
    elif _type_of(message) == "tool":
        ids = str(getattr(message, "tool_call_id", "") or "")
    raw = f"{_type_of(message)}\0{_text_of(message)}\0{ids}".encode("utf-8", "surrogatepass")
    return hashlib.sha256(raw).hexdigest()[:32]


def _events_of(message: Any) -> List[Dict[str, Any]]:
    """Eden events for one conversation message; ``ask_context`` is Eden's own and is not reported."""
    text = _text_of(message)
    kind = _type_of(message)
    if kind == "human":
        return [{"kind": "user_message", "text": text}] if text else []
    if kind == "ai":
        out = [{"kind": "agent_message", "text": text}] if text else []
        for call in getattr(message, "tool_calls", None) or []:
            if isinstance(call, dict) and call.get("name") and call.get("name") != ASK_TOOL:
                out.append({"kind": "tool_call", "tool": call["name"], "input": call.get("args") or {}})
        return out
    if kind == "tool":
        name = getattr(message, "name", None)
        if name and name != ASK_TOOL and text:
            return [{"kind": "tool_result", "tool": name, "output": text}]
    return []


def eden_middleware(eden: Any, check_tools: Any = None) -> Any:
    """Eden for one LangChain conversation, as a ``create_agent`` middleware instance.

    Keep the returned middleware for the conversation's life: it remembers which messages were reported and where
    packets were placed. Pass one ``EdenClient`` (or ``AsyncEden``) whose session id is the conversation's.
    ``check_tools`` selects the calls party-checked before execution: omitted, tools whose names carry an acting verb;
    ``"*"``, every tool but Eden's own; or an iterable/comma list of exact tool names.
    """
    try:
        from langchain.agents.middleware import AgentMiddleware
        from langchain_core.messages import BaseMessage, HumanMessage, ToolMessage
        from langchain_core.tools import StructuredTool
    except ImportError as e:  # pragma: no cover - exercised by users without the optional dependency
        raise ImportError(
            "eden_client.langchain requires LangChain; install langchain in the agent application "
            "(the base eden-client package stays dependency-free)"
        ) from e

    client = getattr(eden, "sync", eden)
    if check_tools is None:
        check_mode = "acting"
        check_names: Set[str] = set()
    elif check_tools == "*":
        check_mode = "all"
        check_names = set()
    else:
        check_mode = "list"
        if isinstance(check_tools, str):
            check_names = {x.strip() for x in check_tools.split(",") if x.strip()}
        else:
            check_names = {str(x) for x in check_tools}

    def selected_for_check(name: str) -> bool:
        if not name or name == ASK_TOOL:
            return False
        if check_mode == "all":
            return True
        if check_mode == "acting":
            # camelCase acting verbs too (`sendEmail`): insert the separator shape the regex reads.
            snake = re.sub(r"(?<=[a-z0-9])(?=[A-Z])", "_", name)
            return ACTING.search(snake) is not None
        return name in check_names

    class EdenLangChainMiddleware(AgentMiddleware):  # type: ignore[misc]
        """One conversation's reporting, packet placement, ask tool and party checks."""

        def __init__(self) -> None:
            self._seen: Dict[str, bool] = {}
            self._answer_copies: Dict[str, int] = {}
            self._first = True
            self._before: Dict[str, str] = {}
            self._after: Dict[str, str] = {}
            self._kept_bytes = 0
            self._queued: List[Dict[str, Any]] = []

            def ask_context(question: str, item: Optional[str] = None) -> str:
                answer = client.ask(question, item=item)
                return with_sources(answer) or "No context available."

            async def ask_context_async(question: str, item: Optional[str] = None) -> str:
                return await asyncio.to_thread(ask_context, question, item)

            self.tools = [
                StructuredTool.from_function(
                    func=ask_context,
                    coroutine=ask_context_async,
                    name=ASK_TOOL,
                    description=ASK_CONTEXT_DESCRIPTION,
                )
            ]
            try:
                client.observe({"kind": "session_start"}, wait_ms=0)
            except Exception:  # noqa: BLE001 - D14
                pass

        def _remember(self, key: str) -> bool:
            if key in self._seen:
                return False
            self._seen[key] = True
            if len(self._seen) > MAX_SEEN:
                self._seen.pop(next(iter(self._seen)))
            return True

        def _copied_keys(self, messages: Iterable[Any]) -> List[str]:
            copies: Dict[str, int] = {}
            keys = []
            for message in messages:
                base = _key_of(message)
                n = copies.get(base, 0) + 1
                copies[base] = n
                keys.append(f"{base}#{n}")
            return keys

        def _keep(self, placements: Dict[str, str], key: str, text: str, live: Set[str]) -> None:
            old = placements.get(key)
            if old is not None:
                self._kept_bytes -= len(old.encode("utf-8"))
                placements.pop(key, None)
            placements[key] = text
            self._kept_bytes += len(text.encode("utf-8"))
            for only_gone in (True, False):
                for placement_map in (self._before, self._after):
                    for k, value in list(placement_map.items()):
                        if self._kept_bytes <= MAX_KEPT_BYTES:
                            return
                        if placement_map is placements and k == key:
                            continue
                        if only_gone and k in live:
                            continue
                        placement_map.pop(k, None)
                        self._kept_bytes -= len(value.encode("utf-8"))

        def _with_packet(self, message: Any, packet: str) -> Any:
            content = getattr(message, "content", "")
            first = {"type": "text", "text": packet}
            blocks = [{"type": "text", "text": content}] if isinstance(content, str) else list(content or [])
            try:
                return message.model_copy(update={"content": [first, *blocks]})
            except Exception:  # noqa: BLE001
                return HumanMessage(content=[first, *blocks])

        def _prepare(self, messages: List[Any]) -> List[Any]:
            """Report new messages and return the prompt with this call's and prior packets placed."""
            try:
                keys = self._copied_keys(messages)
                human_indexes = [i for i, m in enumerate(messages) if _type_of(m) == "human"]
                last_user = human_indexes[-1] if human_indexes else -1
                fresh = []
                for i, key in enumerate(keys):
                    if _type_of(messages[i]) == "system" or not self._remember(key):
                        continue
                    # First sight of a conversation (a restart): only the latest user message is new; old history
                    # is not replayed into Eden as fresh user activity.
                    if not self._first or i >= last_user:
                        fresh.append(i)
                self._first = False

                got: List[Dict[str, Any]] = []
                turn_fresh = False
                for i in fresh:
                    for event in _events_of(messages[i]):
                        waits = event.get("kind") == "user_message" and i == last_user
                        if waits:
                            turn_fresh = True
                        try:
                            result = client.observe(event, wait_ms=None if waits else 0)
                        except Exception:  # noqa: BLE001 - a broken custom client fails open too
                            result = {}
                        injection = result.get("injection") if isinstance(result, dict) else None
                        if injection:
                            got.append(injection)
                try:
                    got.extend(client.pending())
                except Exception:  # noqa: BLE001
                    pass
                got.extend(self._queued)
                self._queued = []

                if got and last_user >= 0 and keys:
                    text = "\n\n".join(str(p.get("text", "")) for p in got if isinstance(p, dict) and p.get("text"))
                    if text:
                        live = set(keys)
                        if turn_fresh:
                            self._keep(self._before, keys[last_user], text, live)
                        else:
                            self._keep(self._after, keys[-1], text, live)

                if not self._before and not self._after:
                    return list(messages)
                out: List[Any] = []
                for i, message in enumerate(messages):
                    key = keys[i]
                    lead = self._before.get(key) if _type_of(message) == "human" else None
                    out.append(self._with_packet(message, lead) if lead else message)
                    tail = self._after.get(key)
                    if tail:
                        out.append(HumanMessage(content=tail))
                return out
            except Exception:  # noqa: BLE001 - D14: report/inject best effort, call with what came
                return list(messages)

        def _result_messages(self, result: Any) -> List[Any]:
            if isinstance(result, BaseMessage):
                return [result]
            messages = getattr(result, "result", None)
            if isinstance(messages, list):
                return [m for m in messages if isinstance(m, BaseMessage)]
            return []

        def _report_result(self, result: Any) -> None:
            """Report the model answer itself, including the final answer of a one-call turn."""
            try:
                for message in self._result_messages(result):
                    base = _key_of(message)
                    n = self._answer_copies.get(base, 0) + 1
                    self._answer_copies[base] = n
                    key = f"{base}#{n}"
                    if not self._remember(key):
                        continue
                    for event in _events_of(message):
                        try:
                            answer = client.observe(event, wait_ms=0)
                            injection = answer.get("injection") if isinstance(answer, dict) else None
                            if injection:
                                self._queued.append(injection)
                        except Exception:  # noqa: BLE001
                            pass
            except Exception:  # noqa: BLE001
                pass

        def _finding(self, tool_name: str, tool_input: Any) -> Optional[Dict[str, Any]]:
            if not selected_for_check(tool_name):
                return None
            try:
                answer = client.check(tool_name, tool_input)
            except Exception:  # noqa: BLE001
                return None
            if isinstance(answer, dict) and answer.get("verdict") == "finding" and isinstance(answer.get("finding"), dict):
                return answer["finding"]
            return None

        def _held(self, request: Any, finding: Dict[str, Any]) -> Any:
            call = getattr(request, "tool_call", {}) or {}
            name = str(call.get("name") or getattr(getattr(request, "tool", None), "name", "") or "tool")
            return ToolMessage(
                content=held_result(name, finding),
                tool_call_id=str(call.get("id") or ""),
                name=name,
            )

        def wrap_model_call(self, request: Any, handler: Any) -> Any:
            messages = self._prepare(list(getattr(request, "messages", []) or []))
            if messages != list(getattr(request, "messages", []) or []):
                request = request.override(messages=messages)
            result = handler(request)
            self._report_result(result)
            return result

        async def awrap_model_call(self, request: Any, handler: Any) -> Any:
            original = list(getattr(request, "messages", []) or [])
            messages = await asyncio.to_thread(self._prepare, original)
            if messages != original:
                request = request.override(messages=messages)
            result = await handler(request)
            await asyncio.to_thread(self._report_result, result)
            return result

        def wrap_tool_call(self, request: Any, handler: Any) -> Any:
            call = getattr(request, "tool_call", {}) or {}
            finding = self._finding(str(call.get("name") or ""), call.get("args") or {})
            if finding is not None:
                return self._held(request, finding)
            return handler(request)

        async def awrap_tool_call(self, request: Any, handler: Any) -> Any:
            call = getattr(request, "tool_call", {}) or {}
            finding = await asyncio.to_thread(self._finding, str(call.get("name") or ""), call.get("args") or {})
            if finding is not None:
                return self._held(request, finding)
            return await handler(request)

    return EdenLangChainMiddleware()
