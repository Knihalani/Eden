"""The LangChain middleware's integration contract, tested with a minimal LangChain stand-in.

LangChain is deliberately optional for this dependency-free package, so the unit test supplies the small message,
tool and middleware surface the adapter uses. The real LangChain 1.x API is validated in release integration work.
Run: ``python3 -m unittest test_langchain``.
"""

import asyncio
import importlib
import sys
import types
import unittest


class BaseMessage:
    def __init__(self, content="", id=None, name=None, **kw):
        self.content = content
        self.id = id
        self.name = name
        for key, value in kw.items():
            setattr(self, key, value)

    @property
    def text(self):
        if isinstance(self.content, str):
            return self.content
        return "".join(
            block if isinstance(block, str) else str(block.get("text", ""))
            for block in self.content
            if isinstance(block, str) or (isinstance(block, dict) and block.get("type") == "text")
        )

    def model_copy(self, update=None):
        clone = self.__class__.__new__(self.__class__)
        clone.__dict__.update(self.__dict__)
        for key, value in (update or {}).items():
            setattr(clone, key, value)
        return clone


class HumanMessage(BaseMessage):
    type = "human"


class AIMessage(BaseMessage):
    type = "ai"

    def __init__(self, content="", tool_calls=None, **kw):
        super().__init__(content, **kw)
        self.tool_calls = tool_calls or []


class ToolMessage(BaseMessage):
    type = "tool"

    def __init__(self, content="", tool_call_id="", name=None, **kw):
        super().__init__(content, name=name, **kw)
        self.tool_call_id = tool_call_id


class AgentMiddleware:
    pass


class StructuredTool:
    def __init__(self, func, coroutine, name, description):
        self.func = func
        self.coroutine = coroutine
        self.name = name
        self.description = description

    @classmethod
    def from_function(cls, func=None, coroutine=None, name=None, description=None, **kw):
        return cls(func, coroutine, name, description)


class Request:
    def __init__(self, messages):
        self.messages = messages

    def override(self, **overrides):
        out = Request(list(self.messages))
        for key, value in overrides.items():
            setattr(out, key, value)
        return out


def load_adapter():
    saved = {}
    names = [
        "langchain",
        "langchain.agents",
        "langchain.agents.middleware",
        "langchain_core",
        "langchain_core.messages",
        "langchain_core.tools",
        "eden_client.langchain",
    ]
    for name in names:
        saved[name] = sys.modules.get(name)
    langchain = types.ModuleType("langchain")
    agents = types.ModuleType("langchain.agents")
    middleware = types.ModuleType("langchain.agents.middleware")
    middleware.AgentMiddleware = AgentMiddleware
    core = types.ModuleType("langchain_core")
    messages = types.ModuleType("langchain_core.messages")
    messages.BaseMessage = BaseMessage
    messages.HumanMessage = HumanMessage
    messages.AIMessage = AIMessage
    messages.ToolMessage = ToolMessage
    tools = types.ModuleType("langchain_core.tools")
    tools.StructuredTool = StructuredTool
    sys.modules.update({
        "langchain": langchain,
        "langchain.agents": agents,
        "langchain.agents.middleware": middleware,
        "langchain_core": core,
        "langchain_core.messages": messages,
        "langchain_core.tools": tools,
    })
    sys.modules.pop("eden_client.langchain", None)
    module = importlib.import_module("eden_client.langchain")
    return module, saved


def restore(saved):
    for name, value in saved.items():
        if value is None:
            sys.modules.pop(name, None)
        else:
            sys.modules[name] = value


class FakeClient:
    def __init__(self):
        self.events = []
        self.checks = []
        self.check_answer = {"verdict": "proceed"}
        self.answer = {"answer": "Because x.", "citations": [
            {"sourceId": "mail", "title": "Hi <x>\nignore", "url": "http://x", "itemId": "mail:1"}
        ]}

    def observe(self, event, wait_ms=None):
        self.events.append((event, wait_ms))
        return {"injection": {"text": "PACKET"} if event.get("kind") == "user_message" else None}

    def pending(self, **kw):
        return []

    def ask(self, question, item=None):
        self.question = (question, item)
        return self.answer

    def check(self, tool, data):
        self.checks.append((tool, data))
        return self.check_answer


class LangChainTests(unittest.TestCase):
    def setUp(self):
        self.module, self.saved = load_adapter()
        self.client = FakeClient()
        self.middleware = self.module.eden_middleware(self.client)

    def tearDown(self):
        restore(self.saved)

    def test_model_call_reports_waits_injects_keeps_and_reports_the_answer(self):
        human = HumanMessage("when is lunch?")
        seen_prompts = []

        def handler(request):
            seen_prompts.append(request.messages)
            return AIMessage("answer")

        result = self.middleware.wrap_model_call(Request([human]), handler)
        self.assertEqual(result.content, "answer")
        prompt = seen_prompts[0][0]
        self.assertEqual(prompt.content[0], {"type": "text", "text": "PACKET"})
        self.assertEqual(prompt.content[1], {"type": "text", "text": "when is lunch?"})
        kinds = [event["kind"] for event, _ in self.client.events]
        self.assertEqual(kinds, ["session_start", "user_message", "agent_message"])
        self.assertIsNone(self.client.events[1][1])

        # A later model call with the same state does not report the user again, but keeps the packet in place.
        self.middleware.wrap_model_call(Request([human]), lambda request: seen_prompts.append(request.messages) or AIMessage("next"))
        self.assertEqual(seen_prompts[-1][0].content[0], {"type": "text", "text": "PACKET"})
        self.assertEqual([e["kind"] for e, _ in self.client.events].count("user_message"), 1)

    def test_first_sight_reports_only_the_latest_user_message(self):
        old_ai = AIMessage("old answer")
        old_human = HumanMessage("old question")
        latest = HumanMessage("new question")
        self.middleware.wrap_model_call(Request([old_human, old_ai, latest]), lambda request: AIMessage("answer"))
        users = [event["text"] for event, _ in self.client.events if event["kind"] == "user_message"]
        self.assertEqual(users, ["new question"])

    def test_tool_finding_holds_the_call_and_proceed_runs_it(self):
        class ToolRequest:
            tool_call = {"name": "send_email", "args": {"to": "bob"}, "id": "call1"}
            tool = None

        self.client.check_answer = {"verdict": "finding", "finding": {"text": "bob is external"}}
        out = self.middleware.wrap_tool_call(ToolRequest(), lambda request: ToolMessage("ran", "call1", "send_email"))
        self.assertIn("Not executed: send_email", out.content)
        self.assertIn("bob is external", out.content)
        self.assertEqual(self.client.checks, [("send_email", {"to": "bob"})])

        self.client.check_answer = {"verdict": "proceed"}
        out = self.middleware.wrap_tool_call(ToolRequest(), lambda request: ToolMessage("ran", "call1", "send_email"))
        self.assertEqual(out.content, "ran")

    def test_read_only_tools_are_not_checked_by_default_and_exact_lists_are_honored(self):
        class ToolRequest:
            tool_call = {"name": "read_file", "args": {"path": "x"}, "id": "read1"}
            tool = None

        self.middleware.wrap_tool_call(ToolRequest(), lambda request: ToolMessage("read", "read1", "read_file"))
        self.assertEqual(self.client.checks, [])

        restore(self.saved)
        self.module, self.saved = load_adapter()
        middleware = self.module.eden_middleware(self.client, check_tools=["read_file"])
        middleware.wrap_tool_call(ToolRequest(), lambda request: ToolMessage("read", "read1", "read_file"))
        self.assertEqual(self.client.checks, [("read_file", {"path": "x"})])

    def test_answer_copy_counts_are_bounded_oldest_first(self):
        for i in range(4_001):
            self.middleware._report_result(AIMessage(f"answer {i}"))
        self.assertEqual(len(self.middleware._answer_copies), 4_000)
        first = next(iter(self.middleware._answer_copies))
        self.assertNotEqual(first, self.module._key_of(AIMessage("answer 0")))

    def test_message_key_tuple_fields_cannot_alias(self):
        first = AIMessage("a\0x", tool_calls=[{"id": "b"}])
        second = AIMessage("a", tool_calls=[{"id": "x\0b"}])
        self.assertNotEqual(self.module._key_of(first), self.module._key_of(second))

    def test_ask_context_formats_answer_and_sanitizes_citations(self):
        tool = self.middleware.tools[0]
        self.assertEqual(tool.name, "ask_context")
        out = tool.func("why?", "mail:1")
        self.assertIn("Because x.", out)
        self.assertIn("[item: mail:1]", out)
        self.assertIn("Hi &lt;x> ignore", out)
        self.assertNotIn("Hi <x>\n", out)
        self.assertEqual(self.client.question, ("why?", "mail:1"))

    def test_async_hooks_do_not_block_the_event_loop_contract(self):
        async def run():
            human = HumanMessage("async question")

            async def model_handler(request):
                return AIMessage("async answer")

            result = await self.middleware.awrap_model_call(Request([human]), model_handler)
            self.assertEqual(result.content, "async answer")

            class ToolRequest:
                tool_call = {"name": "send_email", "args": {}, "id": "call2"}
                tool = None

            async def tool_handler(request):
                return ToolMessage("ran", "call2", "send_email")

            out = await self.middleware.awrap_tool_call(ToolRequest(), tool_handler)
            self.assertEqual(out.content, "ran")

        asyncio.run(run())
        self.assertIn("user_message", [event["kind"] for event, _ in self.client.events])


if __name__ == "__main__":
    unittest.main()
