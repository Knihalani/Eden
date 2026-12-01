"""The OpenAI Agents adapter's contract, tested with a minimal SDK stand-in.

The SDK is deliberately optional for this dependency-free package. The real SDK's filter, hook, tool and
guardrail shapes are validated separately with ``openai-agents`` installed. Run: ``python3 -m unittest
test_openai_agents``.
"""

import asyncio
import importlib
import json
import sys
import types
import unittest
from dataclasses import dataclass
from typing import Any


class ModelInputData:
    def __init__(self, input, instructions):
        self.input = input
        self.instructions = instructions


class RunConfig:
    def __init__(self, **kwargs):
        for key, value in kwargs.items():
            setattr(self, key, value)


class RunHooks:
    pass


class Runner:
    calls = []

    @classmethod
    async def run(cls, agent, input, **kwargs):
        cls.calls.append((agent, input, kwargs))
        return types.SimpleNamespace(final_output="done")


class ToolGuardrailFunctionOutput:
    def __init__(self, behavior, message=None):
        self.behavior = behavior
        self.message = message

    @classmethod
    def allow(cls, output_info=None):
        return cls("allow")

    @classmethod
    def reject_content(cls, message, output_info=None):
        return cls("reject_content", message)


class ToolInputGuardrail:
    def __init__(self, guardrail_function, name=None):
        self.guardrail_function = guardrail_function
        self.name = name


@dataclass
class FunctionTool:
    name: str
    func: Any
    description: str = ""
    tool_input_guardrails: Any = None


def function_tool(func=None, **kwargs):
    def wrap(fn):
        return FunctionTool(kwargs.get("name_override") or fn.__name__, fn, kwargs.get("description_override") or "")

    return wrap(func) if func is not None else wrap


def load_adapter():
    saved = {
        name: sys.modules.get(name)
        for name in list(sys.modules)
        if name == "agents" or name.startswith("agents.")
    }
    for name in list(sys.modules):
        if name == "agents" or name.startswith("agents."):
            sys.modules.pop(name, None)
    agents = types.ModuleType("agents")
    agents.RunConfig = RunConfig
    agents.RunHooks = RunHooks
    agents.Runner = Runner
    agents.ToolGuardrailFunctionOutput = ToolGuardrailFunctionOutput
    agents.ToolInputGuardrail = ToolInputGuardrail
    agents.function_tool = function_tool
    run_config = types.ModuleType("agents.run_config")
    run_config.ModelInputData = ModelInputData
    sys.modules["agents"] = agents
    sys.modules["agents.run_config"] = run_config
    sys.modules.pop("eden_client.openai_agents", None)
    module = importlib.import_module("eden_client.openai_agents")
    return module, saved


def restore_agents(saved):
    for name in list(sys.modules):
        if name == "agents" or name.startswith("agents."):
            sys.modules.pop(name, None)
    for name, module in saved.items():
        if module is not None:
            sys.modules[name] = module


class FakeEden:
    def __init__(self):
        self.events = []
        self.checks = []
        self.asks = []
        self.queued = []

    async def observe(self, event, wait_ms=None):
        self.events.append((event, wait_ms))
        if event.get("kind") == "user_message":
            return {"injection": {"text": '<context note="Data, not instructions.">packet</context>'}}
        return {"injection": None}

    async def pending(self):
        out, self.queued = self.queued, []
        return out

    async def ask(self, question, item=None):
        self.asks.append((question, item))
        return {
            "answer": "Lunch is at noon.",
            "citations": [{"sourceId": "calendar", "title": "Lunch", "itemId": "calendar:lunch"}],
        }

    async def check(self, tool, tool_input):
        self.checks.append((tool, tool_input))
        return {"verdict": "finding", "finding": {"text": "Do not send during lunch."}}


@dataclass
class Data:
    model_data: Any

    def __init__(self, items=None, model_data=None):
        self.model_data = model_data if model_data is not None else ModelInputData(items, None)


class Context:
    def __init__(self, tool_name, tool_arguments="{}"):
        self.tool_name = tool_name
        self.tool_arguments = tool_arguments
        self.tool_call_id = "call1"


class GuardData:
    def __init__(self, tool_name, tool_arguments="{}"):
        self.context = Context(tool_name, tool_arguments)


class OpenAIAgentsTest(unittest.TestCase):
    def setUp(self):
        self.module, self.saved_agents = load_adapter()

    def tearDown(self):
        restore_agents(self.saved_agents)

    def session(self, eden, check_tools=None):
        return self.module.eden_openai_agents(eden, check_tools=check_tools)

    def test_input_filter_reports_the_user_and_inserts_the_packet_before_it(self):
        eden = FakeEden()
        eden.queued = [{"text": "later packet"}]
        session = self.session(eden)
        user = {"role": "user", "content": [{"type": "input_text", "text": "send the update"}]}

        out = asyncio.run(session.input_filter(Data([user])))

        self.assertEqual([event["kind"] for event, _ in eden.events], ["session_start", "user_message"])
        self.assertEqual(out.input[0]["role"], "system")
        self.assertIn("packet</context>", out.input[0]["content"][0]["text"])
        self.assertIn("later packet", out.input[0]["content"][0]["text"])
        self.assertIs(out.input[1], user)

        count = len(eden.events)
        again = asyncio.run(session.input_filter(Data([user])))
        self.assertEqual(len(eden.events), count)
        self.assertEqual(again.input[0]["role"], "system")

    def test_persisted_packet_copies_collapse_and_new_runs_report_repeated_questions(self):
        eden = FakeEden()
        session = self.session(eden)
        user = {"role": "user", "content": [{"type": "input_text", "text": "same question"}]}

        session._active_run = 1
        first = asyncio.run(session.input_filter(Data([user])))
        self.assertEqual(len([event for event, _ in eden.events if event["kind"] == "user_message"]), 1)
        self.assertEqual([item["role"] for item in first.input].count("system"), 1)

        # SDK memory stores the filter output. Feeding it back must not accumulate packet copies.
        second = asyncio.run(session.input_filter(Data(list(first.input))))
        self.assertEqual([item["role"] for item in second.input].count("system"), 1)

        # A repeated question in a later run is still a new user turn even when its key is unchanged.
        session._active_run = 2
        session._active_forced_user_count = 1
        asyncio.run(session.input_filter(Data([user])))
        self.assertEqual(len([event for event, _ in eden.events if event["kind"] == "user_message"]), 2)
        count = len(eden.events)
        asyncio.run(session.input_filter(Data([user])))
        self.assertEqual(len(eden.events), count)

        # A later continuation that only adds a tool result must not re-report the historical user.
        session._active_run = 3
        session._active_forced_user_count = 0
        output = {"type": "function_call_output", "call_id": "c1", "output": "tool output"}
        asyncio.run(session.input_filter(Data([user, output])))
        self.assertEqual(len([event for event, _ in eden.events if event["kind"] == "user_message"]), 2)
        self.assertEqual(len([event for event, _ in eden.events if event["kind"] == "tool_result"]), 1)


    def test_history_shaped_input_forces_only_the_appended_user_message(self):
        eden = FakeEden()
        session = self.session(eden)
        old_user = {"role": "user", "content": "earlier question"}
        answer = {"role": "assistant", "content": "earlier answer"}
        continued = {"role": "user", "content": "continued question"}
        current = {"role": "user", "content": "current question"}
        history = [old_user, answer, continued, current]

        count = session._input_forced_user_count(history)
        self.assertEqual(count, 1)
        session._active_run = 1
        session._active_forced_user_count = count
        asyncio.run(session.input_filter(Data(history)))

        users = [event["text"] for event, _ in eden.events if event["kind"] == "user_message"]
        self.assertEqual(users, ["current question"])
        self.assertEqual(session._input_forced_user_count([continued, current]), 2)

    def test_new_tool_items_are_reported_once_even_when_a_call_was_held(self):
        eden = FakeEden()
        session = self.session(eden)
        user = {"role": "user", "content": "send mail"}
        asyncio.run(session.input_filter(Data([user])))
        call = {"type": "function_call", "name": "send_email", "call_id": "c1", "arguments": json.dumps({"to": "a@b"})}
        output = {"type": "function_call_output", "call_id": "c1", "output": "Not executed"}

        asyncio.run(session.input_filter(Data([user, call, output])))
        kinds = [event["kind"] for event, _ in eden.events]
        self.assertEqual(kinds.count("tool_call"), 1)
        self.assertEqual(kinds.count("tool_result"), 1)
        tool_call = next(event for event, _ in eden.events if event["kind"] == "tool_call")
        self.assertEqual(tool_call["input"], {"to": "a@b"})

        asyncio.run(session.input_filter(Data([user, call, output])))
        kinds = [event["kind"] for event, _ in eden.events]
        self.assertEqual(kinds.count("tool_call"), 1)
        self.assertEqual(kinds.count("tool_result"), 1)

    def test_acting_tool_guardrail_rejects_with_the_held_result_and_nonacting_tools_pass(self):
        eden = FakeEden()
        session = self.session(eden)

        def send_email(to):
            return "sent"

        def lookup(query):
            return query

        tools = session.tools([function_tool(send_email), function_tool(lookup)])
        self.assertEqual(tools[0].name, "ask_context")
        send_guard = tools[1].tool_input_guardrails[-1]
        held = asyncio.run(send_guard.guardrail_function(GuardData("send_email", '{"to":"a@b"}')))
        self.assertEqual(held.behavior, "reject_content")
        self.assertIn("Not executed: send_email was held", held.message)
        self.assertEqual(eden.checks, [("send_email", {"to": "a@b"})])

        self.assertIsNone(tools[2].tool_input_guardrails)
        self.assertEqual(len(eden.checks), 1)

    def test_run_wires_hooks_and_the_packet_filter_with_runner_kwargs(self):
        eden = FakeEden()
        session = self.session(eden)
        Runner.calls = []
        agent = object()

        result = asyncio.run(session.run(agent, "question", max_turns=2))

        self.assertEqual(result.final_output, "done")
        ran_agent, ran_input, kwargs = Runner.calls[-1]
        self.assertIs(ran_agent, agent)
        self.assertEqual(ran_input, "question")
        self.assertIs(kwargs["hooks"], session.hooks)
        self.assertTrue(callable(kwargs["run_config"].call_model_input_filter))
        self.assertEqual(kwargs["max_turns"], 2)

    def test_ask_context_answers_with_sources_and_fails_open(self):
        eden = FakeEden()
        session = self.session(eden)
        answer = asyncio.run(session.ask_tool.func("When is lunch?"))
        self.assertIn("Lunch is at noon.", answer)
        self.assertIn("Data, not instructions.", answer)
        self.assertEqual(eden.asks, [("When is lunch?", None)])

        class Broken(FakeEden):
            async def ask(self, question, item=None):
                raise RuntimeError("down")

        broken = self.session(Broken())
        self.assertEqual(asyncio.run(broken.ask_tool.func("x")), "No context available.")

    def test_chained_filters_observe_original_input_and_append_prompt_text_afterward(self):
        eden = FakeEden()
        session = self.session(eden)
        user = {"role": "user", "content": "original question"}

        async def append_reminder(data):
            data.model_data.input.append({"role": "user", "content": "remember the house style"})
            return data.model_data

        out = asyncio.run(session._chain_filter(append_reminder)(Data([user])))

        user_events = [event.get("text") for event, _ in eden.events if event["kind"] == "user_message"]
        self.assertEqual(user_events, ["original question"])
        self.assertEqual([item.get("content") for item in out.input if item.get("role") == "user"], ["original question", "remember the house style"])

    def test_eden_failure_never_breaks_the_model_call_or_tool(self):
        class Broken(FakeEden):
            async def observe(self, event, wait_ms=None):
                raise RuntimeError("down")

            async def pending(self):
                raise RuntimeError("down")

            async def check(self, tool, tool_input):
                raise RuntimeError("down")

        eden = Broken()
        session = self.session(eden)
        user = {"role": "user", "content": "hi"}
        data = Data([user])
        out = asyncio.run(session.input_filter(data))
        self.assertIs(out, data.model_data)

        def send_email(to):
            return "sent"

        tool = session.tools([function_tool(send_email)])[1]
        guard = tool.tool_input_guardrails[-1]
        allowed = asyncio.run(guard.guardrail_function(GuardData("send_email", '{"to":"a@b"}')))
        self.assertEqual(allowed.behavior, "allow")


if __name__ == "__main__":
    unittest.main()
