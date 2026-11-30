import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

from eden_client import probe_local_model


class ProbeServer:
    def __init__(self, answer):
        self.requests = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                outer.requests.append(json.loads(self.rfile.read(int(self.headers["content-length"]))))
                status, body = answer(outer.requests[-1])
                data = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, *args):
                pass

        self.server = HTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.server.server_port}/v1"

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def chat(text, extra=None):
    message = {"content": text}
    if extra:
        message.update(extra)
    return 200, {"choices": [{"message": message}]}


class ModelProbeTests(unittest.TestCase):
    def server(self, answer):
        probe = ProbeServer(answer)
        self.addCleanup(probe.close)
        return probe

    def test_valid_endpoint_reports_content_and_parseable_json(self):
        probe = self.server(lambda req: chat('{"ok":true}' if "response_format" in req else "yes"))
        got = probe_local_model(probe.url, "m", timeout_s=2)
        self.assertTrue(got["ok"])
        self.assertTrue(got["content"])
        self.assertIs(got["json"], True)
        self.assertEqual(got["problems"], [])
        self.assertEqual(len(probe.requests), 2)

    def test_reasoning_only_is_not_ok_and_names_the_instruct_fix(self):
        probe = self.server(lambda _req: chat("", {"reasoning": "hidden"}))
        got = probe_local_model(probe.url, "m", timeout_s=2)
        self.assertFalse(got["ok"])
        self.assertTrue(got["reasoning_only"])
        self.assertIn("instruct", got["problems"][0])
        self.assertEqual(len(probe.requests), 1)

    def test_json_mode_rejection_is_reported_but_chat_still_ok(self):
        probe = self.server(lambda req: (400, {}) if "response_format" in req else chat("yes"))
        got = probe_local_model(probe.url, "m", timeout_s=2)
        self.assertTrue(got["ok"])
        self.assertTrue(got["json_mode_rejected"])
        self.assertIn("json_object", got["problems"][0])

    def test_bad_url_and_unreachable_endpoint_never_throw(self):
        self.assertFalse(probe_local_model("not-a-url", "m")["ok"])
        got = probe_local_model("http://127.0.0.1:9/v1", "m", timeout_s=1)
        self.assertFalse(got["ok"])
        self.assertTrue(got["problems"])


if __name__ == "__main__":
    unittest.main()
