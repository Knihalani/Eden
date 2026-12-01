"""``AsyncEden``: :class:`EdenClient` for asyncio agents (weak-points-1111.md D5).

The client is synchronous (standard library only); called from an event loop it blocks it for its
``timeout_s`` + ``waitMs`` — up to 3.8 s on a user message. ``AsyncEden`` runs each call in a worker thread
(``asyncio.to_thread``) with the same signatures, the same fail-open contract (D14: ``None``, ``[]`` or
``proceed``, never an exception) and the same ``on_error`` semantics. Sharing one ``AsyncEden`` across tasks is
safe on the same terms as sharing an ``EdenClient`` across threads: each call is one POST and the only mutable
state is a set add.
"""

from __future__ import annotations

import asyncio
import threading
from typing import Any, Dict, List, Optional

from . import EdenClient


class AsyncEden:
    """An :class:`EdenClient` whose every call is a coroutine, run in a worker thread.

    Pass an existing client as ``sync`` to wrap it (a ``LocalEden`` endpoint's client, an ``on_error`` already
    wired); otherwise the arguments are :class:`EdenClient`'s own.
    """

    def __init__(self, *args: Any, sync: Optional[EdenClient] = None, **kwargs: Any) -> None:
        self._sync = sync if sync is not None else EdenClient(*args, **kwargs)

    @property
    def sync(self) -> EdenClient:
        """The wrapped client: the sync contract, and anything without an async form."""
        return self._sync

    async def observe(self, event: Dict[str, Any], wait_ms: Optional[float] = None) -> Dict[str, Any]:
        """``EdenClient.observe`` in a worker thread."""
        return await asyncio.to_thread(self._sync.observe, event, wait_ms)

    async def pending(self, *, stream: bool = False) -> List[Dict[str, Any]]:
        """``EdenClient.pending`` in a worker thread."""
        return await asyncio.to_thread(self._sync.pending, stream=stream)

    async def collect(self, injection: Optional[Dict[str, Any]]) -> List[Dict[str, Any]]:
        """``EdenClient.collect`` in a worker thread."""
        return await asyncio.to_thread(self._sync.collect, injection)

    async def watch_injections(self, reconnect_s: float = 1.0):
        """Yields newly pending batches without blocking the event loop.

        The worker reads only wakeup bytes; this async iterator drains ``pending`` itself. Breaking out can therefore
        leave the worker waiting for one heartbeat timeout, but it cannot keep draining context into an unreachable
        private queue.
        """
        stop = threading.Event()
        loop = asyncio.get_running_loop()
        wakes = asyncio.Queue()

        def post(wake) -> None:
            try:
                loop.call_soon_threadsafe(wakes.put_nowait, wake)
            except RuntimeError:
                # The consumer abandoned the iterator and its loop closed before the worker's heartbeat ended.
                pass

        def produce() -> None:
            try:
                for _ in self._sync._watch_wakeups(stop, reconnect_s):
                    post(True)
                    if stop.is_set():
                        break
            finally:
                post(None)

        threading.Thread(target=produce, daemon=True).start()
        try:
            while True:
                # Waiting here consumes no executor thread, so a wake can always be followed by `pending()`.
                wake = await wakes.get()
                if wake is None:
                    break
                batch = await self.pending(stream=True)
                if batch:
                    yield batch
        finally:
            stop.set()

    async def ask(self, question: str, max_items: Optional[int] = None,
                  timeout_s: Optional[float] = None,
                  item: Optional[str] = None) -> Optional[Dict[str, Any]]:
        """``EdenClient.ask`` in a worker thread."""
        return await asyncio.to_thread(self._sync.ask, question, max_items, timeout_s, item)

    async def check(self, tool: str, input: Any, timeout_s: Optional[float] = None) -> Dict[str, Any]:
        """``EdenClient.check`` in a worker thread."""
        return await asyncio.to_thread(self._sync.check, tool, input, timeout_s)

    async def feedback(self, injection_id: str, used: bool) -> None:
        """``EdenClient.feedback`` in a worker thread."""
        return await asyncio.to_thread(self._sync.feedback, injection_id, used)

    async def forget(self, source_id: Optional[str] = None, timeout_s: Optional[float] = None) -> bool:
        """``EdenClient.forget`` in a worker thread."""
        return await asyncio.to_thread(self._sync.forget, source_id, timeout_s)

    async def health(self, timeout_s: Optional[float] = None) -> Dict[str, Any]:
        """``EdenClient.health`` in a worker thread."""
        return await asyncio.to_thread(self._sync.health, timeout_s)

    async def usage(self, timeout_s: Optional[float] = None) -> Optional[Dict[str, Any]]:
        """``EdenClient.usage`` in a worker thread."""
        return await asyncio.to_thread(self._sync.usage, timeout_s)

    async def sources(self, timeout_s: Optional[float] = None) -> Dict[str, Any]:
        """``EdenClient.sources`` in a worker thread."""
        return await asyncio.to_thread(self._sync.sources, timeout_s)

    async def explain(self, timeout_s: Optional[float] = None) -> List[Dict[str, Any]]:
        """``EdenClient.explain`` in a worker thread."""
        return await asyncio.to_thread(self._sync.explain, timeout_s)

    async def source_changed(self, source_id: str, items: Optional[List[Dict[str, Any]]] = None,
                             removed: Optional[List[str]] = None, refs: Optional[List[str]] = None) -> bool:
        """``EdenClient.source_changed`` in a worker thread."""
        return await asyncio.to_thread(self._sync.source_changed, source_id, items, removed, refs)

    async def source_notice(self, source_id: str) -> Optional[Dict[str, Any]]:
        """``EdenClient.source_notice`` in a worker thread."""
        return await asyncio.to_thread(self._sync.source_notice, source_id)

    async def source_removed(self, source_id: str, refs: List[str]) -> int:
        """``EdenClient.source_removed`` in a worker thread."""
        return await asyncio.to_thread(self._sync.source_removed, source_id, refs)

    async def source_items(self, source_id: str, items: List[Dict[str, Any]]) -> int:
        """``EdenClient.source_items`` in a worker thread."""
        return await asyncio.to_thread(self._sync.source_items, source_id, items)



async def start_local_eden(binary, data_dir=None, *, user_id, session_id, client_options=None, **local_options):
    """Start the owned sidecar without blocking the event loop, returning an ``AsyncEden`` client.

    The arguments and fail-open ``None`` are ``eden_client.local.start_local_eden``'s; startup itself runs in a
    worker thread because spawning and waiting for ``eden-local`` can take seconds. ``close()`` on the returned
    pair remains synchronous and fast.
    """
    from .local import StartedLocalEden, start_local_eden as start_sync

    loop = asyncio.get_running_loop()
    outcome = {}
    finished = threading.Event()
    cancelled = threading.Event()
    cleanup_lock = threading.Lock()
    future = loop.create_future()

    def cleanup():
        made = outcome.get("made")
        if made is None:
            return
        with cleanup_lock:
            if outcome.get("cleaned"):
                return
            outcome["cleaned"] = True
        try:
            made.close()
        except Exception:
            pass

    def deliver_error(error):
        if not future.done():
            future.set_exception(error)

    def deliver_result():
        if not future.done():
            future.set_result(outcome.get("made"))

    def run_start():
        try:
            outcome["made"] = start_sync(
                binary,
                data_dir,
                user_id=user_id,
                session_id=session_id,
                client_options=client_options,
                **local_options,
            )
        except BaseException as e:
            finished.set()
            try:
                loop.call_soon_threadsafe(deliver_error, e)
            except RuntimeError:
                pass
            return
        finished.set()
        if cancelled.is_set():
            cleanup()
            return
        try:
            loop.call_soon_threadsafe(deliver_result)
        except RuntimeError:
            # No loop remains to hand the owner to its caller, so it must not escape this function alive.
            cleanup()

    # A plain thread, not asyncio.to_thread: loop shutdown can cancel an executor job before it begins, which would
    # leave no worker alive to close a sidecar that a cancellation arrived too late to own.
    threading.Thread(target=run_start, daemon=True).start()
    try:
        started = await future
    except asyncio.CancelledError:
        cancelled.set()
        if finished.is_set():
            # ``close`` waits for the child; keep that off the event loop. When startup is still running its own
            # worker performs this cleanup once it finishes, so no extra thread waits on an executor job.
            threading.Thread(target=cleanup, daemon=True).start()
        raise
    if started is None:
        return None
    return StartedLocalEden(AsyncEden(sync=started.client), started.local)
