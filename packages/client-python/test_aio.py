"""Unit tests for AsyncEden (D5): the sync surface as coroutines, the loop free while a call waits. Run from this
directory: ``python3 -m unittest -v test_aio``."""

import asyncio
import contextlib
import json
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch
from http.server import BaseHTTPRequestHandler, HTTPServer

from eden_client import EdenClient
from eden_client.aio import AsyncEden


class Stub:
    """A local server answering every POST with ``(status, body)`` from ``answer(path, body)``; ``delay`` sleeps
    before replying."""

    def __init__(self, answer, delay=0.0):
        stub = self
        self.seen = []
        self.delay = delay

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):  # noqa: N802
                body = json.loads(self.rfile.read(int(self.headers["content-length"])) or b"null")
                stub.seen.append((self.path, body))
                if stub.delay:
                    time.sleep(stub.delay)
                status, out = answer(self.path, body)
                self.send_response(status)
                self.send_header("content-type", "application/json")
                data = json.dumps(out).encode()
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, *args):
                pass

        self.server = HTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.server.server_port}"

    def close(self):
        self.server.shutdown()
        self.server.server_close()


INJ = {"id": "inj_1", "text": "<context>x</context>", "citations": []}


def answer(path, _body):
    if path.startswith("/v1/events"):
        return 200, {"injection": INJ, "pending": True}
    if path == "/v1/pending":
        return 200, {"injections": [INJ]}
    if path == "/v1/ask":
        return 200, {"answer": "a", "citations": []}
    if path == "/v1/check":
        return 200, {"verdict": "proceed", "finding": None}
    if path == "/v1/whoami":
        return 200, {"ok": True}
    if path == "/v1/explain":
        return 200, {"decisions": [{"decision": "answer", "why": "w", "itemIds": []}]}
    if path == "/v1/forget":
        return 200, {"ok": True}
    if path == "/v1/usage":
        return 200, {"tenantId": "local", "modelCalls": 2, "integration": {"asks": 1}}
    if path == "/v1/sources":
        return 200, {"sources": [{"id": "mail", "kind": "mcp"}]}
    if path == "/v1/sources/changed":
        return 200, {"synced": True}
    if path == "/v1/sources/items":
        return 200, {"stored": len(_body.get("items", [])), "skipped": 0}
    if path == "/v1/sources/removed":
        return 200, {"removed": len(_body.get("refs", []))}
    return 200, {}


class AsyncWatchTest(unittest.IsolatedAsyncioTestCase):
    async def test_watch_injections_yields_worker_batches(self):
        class FakeSync:
            def _watch_wakeups(self, stop, reconnect_s=1.0):
                yield None

            def pending(self, stream=False):
                return [INJ]

        out = []
        async for batch in AsyncEden(sync=FakeSync()).watch_injections():
            out.append(batch)
        self.assertEqual(out, [[INJ]])

    async def test_an_idle_watcher_does_not_starve_a_ready_watcher(self):
        class IdleSync:
            def _watch_wakeups(self, stop, reconnect_s=1.0):
                while not stop.is_set():
                    time.sleep(0.005)
                if False:
                    yield None

            def pending(self, stream=False):
                return []

        class ReadySync:
            def _watch_wakeups(self, stop, reconnect_s=1.0):
                yield None

            def pending(self, stream=False):
                return [INJ]

        loop = asyncio.get_running_loop()
        executor = ThreadPoolExecutor(max_workers=1)
        loop.set_default_executor(executor)
        idle_gen = AsyncEden(sync=IdleSync()).watch_injections()
        ready_gen = AsyncEden(sync=ReadySync()).watch_injections()
        idle = asyncio.create_task(idle_gen.__anext__())
        await asyncio.sleep(0.02)
        try:
            batch = await asyncio.wait_for(ready_gen.__anext__(), 0.5)
            self.assertEqual(batch, [INJ])
        finally:
            idle.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await idle
            executor.shutdown(wait=False, cancel_futures=True)


class AsyncSurface(unittest.TestCase):
    def setUp(self):
        self.stub = Stub(answer)
        self.eden = AsyncEden(user_id="u", session_id="s", base_url=self.stub.url, timeout_s=2.0)

    def tearDown(self):
        self.stub.close()

    def test_every_call_is_a_coroutine_with_the_sync_semantics(self):
        async def run():
            e = self.eden
            self.assertEqual(await e.observe({"kind": "user_message", "text": "hi"}),
                             {"injection": INJ, "pending": True})
            self.assertEqual(await e.pending(), [INJ])
            self.assertEqual(await e.collect(INJ), [INJ, INJ])
            self.assertEqual(await e.ask("q"), {"answer": "a", "citations": []})
            self.assertEqual((await e.check("send", {}))["verdict"], "proceed")
            self.assertIsNone(await e.feedback("inj_1", True))
            self.assertTrue(await e.forget())
            self.assertEqual((await e.usage())["modelCalls"], 2)
            self.assertEqual((await e.sources())["sources"], [{"id": "mail", "kind": "mcp"}])
            self.assertTrue((await e.health())["ok"])
            self.assertEqual(await e.explain(), [{"decision": "answer", "why": "w", "itemIds": []}])
            self.assertTrue(await e.source_changed("mail"))
            self.assertEqual(await e.source_notice("mail"), {"synced": True})
            self.assertEqual(await e.source_items("mail", [{"ref": "1", "text": "x"}]), 1)
            self.assertEqual(await e.source_removed("mail", ["2"]), 1)

        asyncio.run(run())


    def test_cancelled_async_startup_closes_the_sidecar_off_the_loop(self):
        closed = threading.Event()
        close_threads = []
        ticks = []

        class Owner:
            def close(self):
                close_threads.append(threading.get_ident())
                time.sleep(0.1)
                closed.set()

        class Made:
            def __init__(self):
                self.client = object()
                self.local = Owner()

            def close(self):
                self.local.close()

        def slow_start(*_args, **_kwargs):
            time.sleep(0.1)
            return Made()

        async def run():
            from eden_client.aio import start_local_eden

            with patch("eden_client.local.start_local_eden", slow_start):
                starting = asyncio.create_task(start_local_eden("bin", "home", user_id="u", session_id="s"))
                await asyncio.sleep(0)
                starting.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await starting

                async def tick():
                    while not closed.is_set():
                        ticks.append(True)
                        await asyncio.sleep(0.01)

                ticking = asyncio.create_task(tick())
                for _ in range(100):
                    if closed.is_set():
                        break
                    await asyncio.sleep(0.01)
                await ticking

        main_thread = threading.get_ident()
        asyncio.run(run())
        self.assertTrue(closed.is_set())
        self.assertEqual(len(close_threads), 1)
        self.assertNotEqual(close_threads[0], main_thread)
        self.assertTrue(ticks)

    def test_cancelled_async_startup_closes_even_when_the_loop_exits_first(self):
        closed = threading.Event()

        class Owner:
            def close(self):
                closed.set()

        class Made:
            def __init__(self):
                self.client = object()
                self.local = Owner()

            def close(self):
                self.local.close()

        def slow_start(*_args, **_kwargs):
            time.sleep(0.15)
            return Made()

        async def run():
            from eden_client.aio import start_local_eden

            with patch("eden_client.local.start_local_eden", slow_start):
                starting = asyncio.create_task(start_local_eden("bin", "home", user_id="u", session_id="s"))
                await asyncio.sleep(0)
                starting.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await starting
            # The loop returns at once; the startup worker is still running and finishes after it closes.

        asyncio.run(run())
        self.assertTrue(closed.wait(1.0))

    def test_a_call_does_not_block_the_loop(self):
        slow = Stub(answer, delay=0.3)
        try:
            async def run():
                e = AsyncEden(user_id="u", session_id="s", base_url=slow.url, timeout_s=2.0)
                state = {"ticks": 0, "done": False}

                async def tick():
                    while not state["done"]:
                        state["ticks"] += 1
                        await asyncio.sleep(0.05)

                ticking = asyncio.create_task(tick())
                await e.observe({"kind": "user_message", "text": "hi"})
                state["done"] = True
                await ticking
                # A call run on the loop lets no tick in for the whole 0.3 s; a worker thread does.
                self.assertGreater(state["ticks"], 0)

            asyncio.run(run())
        finally:
            slow.close()

    def test_concurrent_calls_each_answer(self):
        async def run():
            return await asyncio.gather(self.eden.ask("one"), self.eden.ask("two"), self.eden.pending())

        asks, _asks_again, pending = asyncio.run(run())
        self.assertEqual(asks["answer"], "a")
        self.assertEqual(pending, [INJ])

    def test_guard_tool_holds_a_finding(self):
        """An AsyncEden under guard_tool/guard_tools still runs the party check (review of D2013): the wrapper's
        coroutine `check` must not read as a pass."""

        def deny(path, _body):
            if path == "/v1/check":
                return 200, {"verdict": "finding",
                             "finding": {"id": "f1", "text": "the recipient is not Oskar"}}
            return answer(path, _body)

        stub = Stub(deny)
        try:
            e = AsyncEden(user_id="u", session_id="s", base_url=stub.url, timeout_s=2.0)
            from eden_client import guard_tool, guard_tools
            ran = []

            def send(to):
                ran.append(to)
                return "sent"

            guarded = guard_tool(e, "send", send)
            self.assertIn("Not executed", guarded("mallory"))
            self.assertEqual(ran, [])

            async def send_async(to):
                ran.append(to)
                return "sent"

            wrapped = guard_tools(e, {"send_async": send_async})["send_async"]
            self.assertIn("Not executed", asyncio.run(wrapped("mallory")))
            self.assertEqual(ran, [])
        finally:
            stub.close()

    def test_wraps_an_existing_client(self):
        errors = []
        sync = EdenClient(user_id="u", session_id="s", base_url="http://127.0.0.1:9", timeout_s=0.2,
                          on_error=errors.append)
        e = AsyncEden(sync=sync)
        self.assertIs(e.sync, sync)
        self.assertIsNone(asyncio.run(e.ask("q")))
        self.assertTrue(errors)


if __name__ == "__main__":
    unittest.main()
