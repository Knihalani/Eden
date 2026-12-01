"""Optional OpenAI Agents SDK integration.

Dependency-free until ``eden_openai_agents`` is called. The returned session wires Eden into the
official mutation points the SDK exposes: ``RunConfig.call_model_input_filter`` for packets,
``RunHooks`` for agent/tool events, a ``function_tool`` for ``ask_context``, and input guardrails for
acting tools. All Eden calls fail open.
"""

import asyncio
import hashlib
import inspect
import json
import re
from dataclasses import is_dataclass, replace
from typing import Any, Dict, Iterable, List, Set

from . import ASK_CONTEXT_DESCRIPTION, held_result, with_sources

ASK_TOOL = "ask_context"
MAX_PACKET_BYTES = 64_000
MAX_SEEN = 4_000


def _remember(seen: Dict[str, bool], key: str) -> bool:
    """One bounded exactly-once key set; oldest entries fall out past MAX_SEEN."""
    if key in seen:
        return False
    seen[key] = True
    if len(seen) > MAX_SEEN:
        seen.pop(next(iter(seen)))
    return True

# The same acting-verb default as the other adapters (D376, D420): a name carrying one of these verbs as
# a word acts on someone's behalf. camelCase is split before matching.
ACTING = re.compile(
    r"(?:^|[_\-.])(send|reply|forward|share|invite|invites|book|schedule|pay|transfer|grant|post|purchase|order"
    r"|create|update|add|respond|deploy)(?=$|[_\-.])",
    re.I,
)


def _jsonable(value: Any) -> Any:
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    if isinstance(value, dict):
        return {str(k): _jsonable(v) for k, v in sorted(value.items(), key=lambda kv: str(kv[0]))}
    if isinstance(value, (list, tuple)):
        return [_jsonable(v) for v in value]
    dump = getattr(value, "model_dump", None)
    if callable(dump):
        try:
            return _jsonable(dump())
        except Exception:  # noqa: BLE001
            pass
    return repr(value)


def _key_of(item: Any) -> str:
    try:
        raw = json.dumps(_jsonable(item), sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    except Exception:  # noqa: BLE001
        raw = repr(item)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _content_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, dict):
        text = content.get("text")
        return text if isinstance(text, str) else ""
    if isinstance(content, (list, tuple)):
        return "\n".join(part for part in (_content_text(x) for x in content) if part)
    text = getattr(content, "text", None)
    return text if isinstance(text, str) else ""


def _text_of(item: Any) -> str:
    if isinstance(item, dict):
        return _content_text(item.get("content") or item.get("output") or "")
    return _content_text(getattr(item, "content", "") or getattr(item, "output", ""))


def _role_of(item: Any) -> str:
    if isinstance(item, dict):
        return str(item.get("role") or "")
    return str(getattr(item, "role", "") or "")


def _render(value: Any) -> str:
    if isinstance(value, str):
        return value
    try:
        return json.dumps(_jsonable(value), sort_keys=True, ensure_ascii=False)
    except Exception:  # noqa: BLE001
        return repr(value)


def _injections_of(result: Any) -> List[Dict[str, Any]]:
    if isinstance(result, dict):
        injection = result.get("injection")
        if isinstance(injection, dict) and isinstance(injection.get("text"), str):
            return [injection]
        injections = result.get("injections")
    else:
        injections = result
    if not isinstance(injections, list):
        return []
    return [i for i in injections if isinstance(i, dict) and isinstance(i.get("text"), str)]


def eden_openai_agents(eden: Any, check_tools: Any = None) -> Any:
    """Eden for one OpenAI Agents conversation.

    Keep the returned object for the conversation's life and pass one client whose session id is that
    conversation's. Typical wiring::

        session = eden_openai_agents(eden)
        agent = Agent(..., tools=session.tools([send_email]))
        result = await session.run(agent, question)

    ``check_tools`` selects the calls checked before execution: omitted, tools whose names carry an
    acting verb; ``"*"``, every tool but Eden's own; or an iterable/comma list of exact names.
    """
    try:
        from agents import RunConfig, RunHooks, Runner, ToolGuardrailFunctionOutput, ToolInputGuardrail, function_tool
        from agents.run_config import ModelInputData
    except ImportError as e:  # pragma: no cover - exercised by users without the optional dependency
        raise ImportError(
            "eden_client.openai_agents requires the OpenAI Agents SDK; install openai-agents in the agent "
            "application (the base eden-client package stays dependency-free)"
        ) from e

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
            snake = re.sub(r"(?<=[a-z0-9])(?=[A-Z])", "_", name)
            return ACTING.search(snake) is not None
        return name in check_names

    class EdenOpenAIAgentsSession:
        """One conversation's observation, packet injection, ask tool and acting-tool guardrails."""

        def __init__(self) -> None:
            self._seen: Dict[str, bool] = {}
            self._first = True
            self._started = False
            self._packet_texts: List[str] = []
            self._client = eden
            self._direct: List[Dict[str, Any]] = []
            self._reported_agent_texts: Dict[str, bool] = {}
            self._reported_tool_calls: Dict[str, bool] = {}
            self._reported_tool_results: Dict[str, bool] = {}
            self._tool_names: Dict[str, str] = {}
            self._run_serial = 0
            self._active_run = 0
            self._scanned_run = 0
            self._run_lock = asyncio.Lock()
            self._active_forced_user_count = 0

            async def ask_context_async(question: str, item: str = "") -> str:
                """Ask the user's context partner a question."""
                try:
                    answer = await self._call("ask", question, item=item or None)
                    text = with_sources(answer) if isinstance(answer, dict) else ""
                    return text or "No context available."
                except Exception:  # noqa: BLE001 - fail open (D14)
                    return "No context available."

            self.ask_tool = function_tool(
                name_override=ASK_TOOL,
                description_override=ASK_CONTEXT_DESCRIPTION,
                strict_mode=False,
            )(ask_context_async)
            self.hooks = self._make_hooks()

        async def _call(self, name: str, *args: Any, **kwargs: Any) -> Any:
            fn = getattr(self._client, name)
            if inspect.iscoroutinefunction(fn):
                out = fn(*args, **kwargs)
            else:
                out = await asyncio.to_thread(fn, *args, **kwargs)
            if inspect.isawaitable(out):
                return await out
            return out

        async def _observe(self, event: Dict[str, Any], wait: bool = False) -> List[Dict[str, Any]]:
            try:
                kwargs = {"wait_ms": None} if wait else {"wait_ms": 0}
                result = await self._call("observe", event, **kwargs)
                return _injections_of(result)
            except Exception:  # noqa: BLE001 - fail open (D14)
                return []

        def _copied_keys(self, items: Iterable[Any]) -> List[str]:
            copies: Dict[str, int] = {}
            keys = []
            for item in items:
                base = _key_of(item)
                n = copies.get(base, 0) + 1
                copies[base] = n
                keys.append(f"{base}#{n}")
            return keys

        async def _report_tool_call(self, name: str, tool_input: Any, call_id: str = "") -> List[Dict[str, Any]]:
            if not name or name == ASK_TOOL:
                return []
            key = call_id or hashlib.sha256((name + _render(tool_input)).encode("utf-8")).hexdigest()
            if not _remember(self._reported_tool_calls, key):
                return []
            return await self._observe({"kind": "tool_call", "tool": name, "input": tool_input})

        async def _report_tool_result(self, name: str, output: Any, call_id: str = "") -> List[Dict[str, Any]]:
            if not name or name == ASK_TOOL:
                return []
            key = call_id or hashlib.sha256((name + _render(output)).encode("utf-8")).hexdigest()
            if not _remember(self._reported_tool_results, key):
                return []
            return await self._observe({"kind": "tool_result", "tool": name, "output": _render(output)})

        def _input_forced_user_count(self, input_value: Any) -> int:
            if isinstance(input_value, str):
                return 1
            if not isinstance(input_value, list):
                return 0
            # Manual histories and new-turn arrays both put the user's new message at the end. Forcing
            # only trailing user items covers repeated/trimmed questions without treating an older user
            # in a tool-result continuation as a new turn.
            end = len(input_value)
            while end and _role_of(input_value[end - 1]) in {"system", "developer"}:
                end -= 1
            count = 0
            for i in range(end - 1, -1, -1):
                if _role_of(input_value[i]) != "user":
                    break
                count += 1
            prefix = input_value[: end - count]
            history_shaped = any(
                _role_of(item) == "assistant"
                or (isinstance(item, dict) and item.get("type") in {"function_call", "function_call_output"})
                for item in prefix
            )
            # A history-shaped array cannot say which of several trailing user messages were already
            # part of the past. Trust only its appended question; user-turn-shaped arrays are new turns.
            return min(count, 1) if history_shaped else count

        def _add_packet_texts(self, texts: Iterable[str]) -> None:
            for text in texts:
                if text.strip() and text not in self._packet_texts:
                    self._packet_texts.append(text)
            # Evict whole old packets, never cut one open; 64 KiB is far beyond ordinary local packets.
            while self._packet_texts and len("\n\n".join(self._packet_texts).encode("utf-8")) > MAX_PACKET_BYTES:
                self._packet_texts.pop(0)

        async def _scan_items(self, items: List[Any]) -> List[Dict[str, Any]]:
            keys = self._copied_keys(items)
            user_indexes = [i for i, item in enumerate(items) if _role_of(item) == "user"]
            latest_user = user_indexes[-1] if user_indexes else -1
            run_changed = self._active_run != self._scanned_run
            forced_users: Set[int] = set()
            if run_changed and self._active_forced_user_count:
                # Session history precedes new input, so user-turn-shaped input means trailing copies.
                left = self._active_forced_user_count
                for i in range(len(items) - 1, -1, -1):
                    if not left:
                        break
                    if _role_of(items[i]) == "user":
                        forced_users.add(i)
                        left -= 1
            fresh = [i for i, key in enumerate(keys) if key not in self._seen or i in forced_users]
            if self._first:
                # Backfilled history is the conversation's past, not a burst of new user messages.
                # Mark every copied item seen now; otherwise the skipped history is replayed on the
                # second model call as though it had just happened.
                for key in keys:
                    _remember(self._seen, key)
                fresh = [i for i in fresh if i == latest_user or i in forced_users]
                self._first = False
            self._scanned_run = self._active_run
            for i in fresh:
                _remember(self._seen, keys[i])

            for item in items:
                if isinstance(item, dict) and item.get("type") == "function_call":
                    call_id = str(item.get("call_id") or "")
                    name = str(item.get("name") or "")
                    if call_id and name:
                        self._tool_names[call_id] = name
                        if len(self._tool_names) > MAX_SEEN:
                            self._tool_names.pop(next(iter(self._tool_names)))

            got: List[Dict[str, Any]] = []
            if not self._started:
                self._started = True
                got.extend(await self._observe({"kind": "session_start"}))
            for i in fresh:
                item = items[i]
                if _role_of(item) == "user":
                    text = _text_of(item).strip()
                    if text:
                        latest = bool(user_indexes and i == user_indexes[-1])
                        got.extend(await self._observe({"kind": "user_message", "text": text}, wait=latest))
                    continue
                if not isinstance(item, dict):
                    continue
                if item.get("type") == "function_call":
                    name = str(item.get("name") or "")
                    raw = item.get("arguments") or "{}"
                    try:
                        tool_input = json.loads(raw) if isinstance(raw, str) else raw
                    except Exception:  # noqa: BLE001
                        tool_input = {"input": raw}
                    got.extend(await self._report_tool_call(name, tool_input, str(item.get("call_id") or "")))
                elif item.get("type") == "function_call_output":
                    call_id = str(item.get("call_id") or "")
                    name = self._tool_names.get(call_id, "tool")
                    got.extend(await self._report_tool_result(name, item.get("output") or "", call_id))
            return got

        async def _scan_input(self, data: Any) -> Any:
            """Scan application input and remove persisted Eden packet copies before prompt filters run."""
            model_data = data.model_data
            try:
                # SDK-managed memory persists the filter's output. Treat earlier Eden system packets as
                # this session's packet state rather than accumulating another copy on every turn.
                items = []
                persisted_packets = []
                for item in list(model_data.input or []):
                    text = _text_of(item)
                    if _role_of(item) == "system" and "Data, not instructions." in text:
                        persisted_packets.append(text)
                    else:
                        items.append(item)
                self._add_packet_texts(persisted_packets)
                got = await self._scan_items(items)
                direct, self._direct = self._direct, []
                got.extend(direct)
                try:
                    got.extend(_injections_of(await self._call("pending")))
                except Exception:  # noqa: BLE001 - fail open (D14)
                    pass
                fresh = [
                    str(i.get("text", ""))
                    for i in got
                    if isinstance(i.get("text"), str) and i.get("text").strip()
                ]
                self._add_packet_texts(fresh)
                if not persisted_packets:
                    return model_data
                return ModelInputData(input=items, instructions=model_data.instructions)
            except Exception:  # noqa: BLE001 - never break the model call (D14)
                return model_data

        def _inject_packet(self, model_data: Any) -> Any:
            packet = "\n\n".join(self._packet_texts)
            if not packet:
                return model_data
            items = list(model_data.input or [])
            insert_at = len(items)
            for i in range(len(items) - 1, -1, -1):
                if _role_of(items[i]) == "user":
                    insert_at = i
                    break
            packet_item = {
                "role": "system",
                "content": [{"type": "input_text", "text": packet}],
            }
            items.insert(insert_at, packet_item)
            return ModelInputData(input=items, instructions=model_data.instructions)

        async def input_filter(self, data: Any, _agent: Any = None) -> Any:
            """The ``RunConfig.call_model_input_filter``: scan new input and insert Eden's packet."""
            return self._inject_packet(await self._scan_input(data))

        def run_config(self, **kwargs: Any) -> Any:
            """A ``RunConfig`` wired with this session's input filter; extra keyword arguments pass through."""
            return RunConfig(call_model_input_filter=self.input_filter, **kwargs)

        def _chain_filter(self, existing: Any) -> Any:
            async def chained(data: Any) -> Any:
                # Eden observes application input before prompt filters, then injects after them so
                # trimming cannot drop the packet; user-role reminders they append are not user turns.
                scanned = await self._scan_input(data)
                filtered = existing(replace(data, model_data=scanned))
                if inspect.isawaitable(filtered):
                    filtered = await filtered
                return self._inject_packet(filtered if filtered is not None else scanned)

            return chained

        async def run(self, agent: Any, input: Any, **kwargs: Any) -> Any:
            """Run ``agent`` with this session's hooks and packet filter wired.

            Extra keyword arguments pass through to ``Runner.run``. A caller-supplied ``run_config`` keeps its
            settings; its input filter runs first when it has one, with Eden's packet injection applied after it.
            """
            hooks = kwargs.pop("hooks", None) or self.hooks
            config = kwargs.pop("run_config", None)
            if config is None:
                config = self.run_config()
            else:
                existing = getattr(config, "call_model_input_filter", None)
                if existing is None:
                    config = replace(config, call_model_input_filter=self.input_filter)
                elif existing is not self.input_filter:

                    chained = self._chain_filter(existing)

                    config = replace(config, call_model_input_filter=chained)
            # One session is one ordered conversation: concurrent runs would interleave its exactly-once
            # scan state, so they are serialized here.
            async with self._run_lock:
                self._run_serial += 1
                self._active_run = self._run_serial
                self._active_forced_user_count = self._input_forced_user_count(input)
                self._reported_agent_texts.clear()
                try:
                    return await Runner.run(agent, input, hooks=hooks, run_config=config, **kwargs)
                finally:
                    self._active_forced_user_count = 0

        async def _guardrail(self, data: Any) -> Any:
            try:
                name = str(getattr(data.context, "tool_name", "") or getattr(getattr(data, "tool", None), "name", ""))
                if not selected_for_check(name):
                    return ToolGuardrailFunctionOutput.allow()
                raw = getattr(data.context, "tool_arguments", "") or "{}"
                try:
                    tool_input = json.loads(raw)
                except Exception:  # noqa: BLE001
                    tool_input = {"input": raw}
                answer = await self._call("check", name, tool_input)
                finding = (
                    answer.get("finding")
                    if isinstance(answer, dict) and answer.get("verdict") == "finding"
                    else None
                )
                if isinstance(finding, dict) and isinstance(finding.get("text"), str):
                    return ToolGuardrailFunctionOutput.reject_content(held_result(name, finding))
            except Exception:  # noqa: BLE001 - fail open (D14)
                pass
            return ToolGuardrailFunctionOutput.allow()

        def _guard(self, tool: Any) -> Any:
            name = str(getattr(tool, "name", "") or "")
            if not selected_for_check(name) or not is_dataclass(tool):
                return tool
            existing = list(getattr(tool, "tool_input_guardrails", None) or [])
            if any(getattr(guard, "name", None) == "eden_check" for guard in existing):
                return tool
            guardrail = ToolInputGuardrail(guardrail_function=self._guardrail, name="eden_check")
            try:
                return replace(tool, tool_input_guardrails=[*existing, guardrail])
            except Exception:  # noqa: BLE001
                return tool

        def tools(self, tools: Iterable[Any]) -> List[Any]:
            """``ask_context`` plus the given tools, with acting tools checked before execution."""
            return [self.ask_tool, *[self._guard(tool) for tool in tools]]

        async def _report_tool_event(self, event: Dict[str, Any]) -> None:
            got = await self._observe(event)
            if got:
                self._direct.extend(got)

        async def _report_agent_text(self, text: str) -> None:
            text = text.strip()
            if not text:
                return
            key = hashlib.sha256(text.encode("utf-8")).hexdigest()
            if not _remember(self._reported_agent_texts, key):
                return
            await self._report_tool_event({"kind": "agent_message", "text": text})

        def _make_hooks(self) -> Any:
            session = self

            class EdenHooks(RunHooks):
                async def on_tool_start(self, context: Any, agent: Any, tool: Any) -> None:
                    name = str(getattr(context, "tool_name", "") or getattr(tool, "name", "") or "")
                    if name == ASK_TOOL:
                        return
                    raw = getattr(context, "tool_arguments", "") or "{}"
                    try:
                        tool_input = json.loads(raw)
                    except Exception:  # noqa: BLE001
                        tool_input = {"input": raw}
                    call_id = str(getattr(context, "tool_call_id", "") or "")
                    session._direct.extend(await session._report_tool_call(name, tool_input, call_id))

                async def on_tool_end(self, context: Any, agent: Any, tool: Any, result: Any) -> None:
                    name = str(getattr(context, "tool_name", "") or getattr(tool, "name", "") or "")
                    if name != ASK_TOOL:
                        call_id = str(getattr(context, "tool_call_id", "") or "")
                        session._direct.extend(await session._report_tool_result(name, result, call_id))

                async def on_llm_end(self, context: Any, agent: Any, response: Any) -> None:
                    pieces = []
                    for item in getattr(response, "output", []) or []:
                        pieces.append(_text_of(item))
                    await session._report_agent_text("\n".join(part for part in pieces if part))

                async def on_agent_end(self, context: Any, agent: Any, output: Any) -> None:
                    await session._report_agent_text(_render(output))

            return EdenHooks()

    return EdenOpenAIAgentsSession()
