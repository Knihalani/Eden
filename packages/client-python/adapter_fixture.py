"""Shared test doubles for the per-process adapter tests."""

import tempfile

PACKET = {"text": "packet-text"}


class FakeClient:
    made = []
    all_events = []
    fail_all = False

    def __init__(self, **kw):
        self.kw = kw
        self.events = type(self).all_events
        self.check_answer = {"verdict": "proceed", "finding": None}
        self.inject_kinds = set()
        self.fail = type(self).fail_all
        type(self).made.append(self)

    def observe(self, event, wait_ms=None):
        if self.fail:
            raise RuntimeError("down")
        self.events.append((event, wait_ms))
        kinds = {"user_message"} | self.inject_kinds
        packet = PACKET if event.get("kind") in kinds else None
        return {"injection": packet, "pending": False}

    def collect(self, injection):
        return [injection] if injection else []

    def pending(self):
        return []

    def check(self, tool, data):
        if self.fail:
            raise RuntimeError("down")
        return self.check_answer


def make_plugin(adapter, env=None, home=None, *, client=FakeClient):
    client.made = []
    tmp = home or tempfile.mkdtemp()
    return adapter(env={"EDEN_USER_ID": "alice@x.com", "EDEN_URL": "http://eden:8790",
                        "EDEN_CHECK_TOOLS": "*", **(env or {})},
                   client_factory=client, home=tmp)


def kinds(events):
    return [e[0]["kind"] for e in events]
