"""Local supervisor lifecycle and transport checks; no Hermes or model dependencies."""

import asyncio
import concurrent.futures
import contextlib
import io
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from eden_client import EdenClient
from eden_client.aio import AsyncEden, start_local_eden as start_local_eden_async
from eden_client import LocalEden as TopLevelLocalEden
from eden_client import find_local_binary as top_find_local_binary
from eden_client import start_local_eden as top_start_local_eden
from eden_client.local import LocalEden, find_local_binary, start_local_eden


SCRIPT = '''#!{python}
import http.server, json, os, signal, sys, threading, time
from pathlib import Path
root = Path({root!r})
mode = {mode!r}
with open(root / "starts", "a") as f: f.write(str(os.getpid()) + "\\n")
if mode == "dump-env":
    (root / "env").write_text(json.dumps(dict(os.environ)))
if mode == "exit-before-ready": sys.exit(1)
if mode == "garbage-port": print("EDEN_LOCAL_READY 99999", flush=True)
if mode == "garbage": print("x" * 70000, flush=True)
if mode in ("never-ready", "garbage-port", "garbage"):
    time.sleep(60)
class Handler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        if self.path == "/followed": (root / "followed").touch()
        if self.headers.get("Authorization") != "Bearer " + os.environ["EDEN_LOCAL_TOKEN"]:
            self.send_response(401); self.end_headers(); return
        if (root / "redirect").exists():
            self.send_response(302)
            self.send_header("Location", "/followed")
            self.end_headers(); return
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))) or b'{{}}')
        with open(root / "requests", "a") as f:
            f.write(json.dumps({{"path": self.path, "body": body}}) + "\\n")
        if self.path == "/v1/ask": out = {{"answer": "answer to " + body["question"], "citations": []}}
        elif self.path.startswith("/v1/events"): out = {{"injection": None, "pending": False}}
        elif self.path == "/v1/pending": out = {{"injections": []}}
        elif self.path == "/v1/check": out = {{"verdict": "proceed", "finding": None}}
        else: out = {{"ok": True}}
        self.send_response(200); self.end_headers(); self.wfile.write(json.dumps(out).encode())
    do_GET = do_POST
    def log_message(self, *args): pass
http.server.HTTPServer.request_queue_size = 64
server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
def lifetime():
    sys.stdin.buffer.read()
    os._exit(0)
if mode != "ignores-stdin": threading.Thread(target=lifetime, daemon=True).start()
else: signal.signal(signal.SIGTERM, signal.SIG_IGN)
if mode == "slow-ready": time.sleep(2)
# Raw bytes: text-mode stdout on Windows translates LF again, so crlf mode must not use print(end=...).
sys.stdout.buffer.write(b"EDEN_LOCAL_READY %d%s" % (server.server_port, b"\\r\\n" if mode == "crlf" else b"\\n"))
sys.stdout.buffer.flush()
if mode == "spam-stdout":
    sys.stdout.write("x" * (256 * 1024)); sys.stdout.flush()
if mode == "spam-stderr":
    sys.stderr.write("x" * (3 * 1024 * 1024)); sys.stderr.flush()
if mode == "crash-after-ready":
    threading.Timer(0.2, lambda: os._exit(1)).start()
server.serve_forever()
'''


# A .cmd shim's interpreter needs the system variables LocalEden forwards to the child.
WINDOWS_ENV = ({k: os.environ[k] for k in ("SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT") if k in os.environ}
               if sys.platform == "win32" else {})


def wait_for(predicate, timeout=3):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.02)
    return False


class LocalTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.owners = []

    def tearDown(self):
        for owner in self.owners:
            owner.close()
        self.temp.cleanup()

    def binary(self, mode="normal"):
        binary = self.root / "fake"
        binary.write_text(SCRIPT.format(python=sys.executable, root=str(self.root), mode=mode))
        if sys.platform == "win32":
            # Windows executes no shebang: a .cmd shim puts the script on PATH-free subprocess.Popen.
            shim = self.root / "fake.cmd"
            shim.write_text(f'@"{sys.executable}" "{binary}" %*\r\n', newline="")
            return shim
        binary.chmod(0o700)
        return binary

    def owner(self, mode="normal", **kwargs):
        owner = LocalEden(self.binary(mode), self.root / "data", **kwargs)
        self.owners.append(owner)
        return owner

    def test_command_may_carry_arguments(self):
        script = self.binary()
        owner = LocalEden([sys.executable, str(script)], self.root / "data")
        self.owners.append(owner)
        self.assertIsNotNone(owner.endpoint())
        owner.close()

    @unittest.skipUnless(sys.platform == "darwin", "the quarantine strip is macOS-only")
    def test_darwin_quarantine_stripped_before_spawn(self):
        with patch("eden_client.local.subprocess.run", wraps=subprocess.run) as run:
            owner = self.owner()
            self.assertIsNotNone(owner.endpoint())
            owner.close()
            self.assertIn(
                ["xattr", "-d", "com.apple.quarantine", str(self.root / "fake")],
                [call.args[0] for call in run.call_args_list],
            )

    def test_find_local_binary_uses_path_and_standard_install(self):
        path_bin = self.root / "path-bin"
        path_bin.mkdir()
        binary = path_bin / "eden-local"
        binary.write_text("")
        binary.chmod(0o700)
        self.assertEqual(find_local_binary({"PATH": str(path_bin)}), binary)
        home_bin = self.root / "home" / ".local" / "bin"
        home_bin.mkdir(parents=True)
        standard = home_bin / "eden-local"
        standard.write_text("")
        self.assertEqual(find_local_binary({"PATH": "", "HOME": str(self.root / "home")}), standard)

    def test_start_local_eden_returns_a_working_client_and_maps_application_ids(self):
        errors = []
        started = start_local_eden(
            self.binary(),
            self.root / "data",
            user_id="alice+work@example.com",
            session_id="chat/123",
            map_ids=True,
            client_options={"on_error": errors.append},
        )
        try:
            self.assertIsNotNone(started)
            self.assertTrue(started.client.health()["ok"])
            self.assertEqual(errors, [])
            process = started.local._process
        finally:
            if started is not None:
                started.close()
        self.assertIsNotNone(process.poll())
        self.assertIsNone(start_local_eden(self.root / "missing", self.root / "other", user_id="u", session_id="s"))


    def test_start_local_eden_discovers_the_binary_with_one_positional_home(self):
        self.binary()
        with patch("eden_client.local.find_local_binary", return_value=self.root / "fake"):
            started = start_local_eden(self.root / "discovered-data", user_id="u", session_id="s")
        try:
            self.assertIsNotNone(started)
            self.assertTrue(started.client.health()["ok"])
        finally:
            if started is not None:
                started.close()

    def test_start_local_eden_preflights_the_resolved_model_without_failing_closed(self):
        err = io.StringIO()
        with (
            patch("eden_client.local.find_local_binary", return_value=self.root / "fake"),
            patch("eden_client.local.LocalEden") as local_class,
            patch("eden_client.model_probe.probe_local_model", return_value={"problems": ["empty content"]}) as probe,
            contextlib.redirect_stderr(err),
        ):
            local_class.return_value.endpoint.return_value = None
            started = start_local_eden(
                self.root / "data",
                user_id="u",
                session_id="s",
                model="m",
                model_base_url="http://127.0.0.1:1/v1",
                model_api_key="k",
            )
        self.assertIsNone(started)
        deadline = time.time() + 2
        while not err.getvalue() and time.time() < deadline:
            time.sleep(0.01)
        probe.assert_called_once_with("http://127.0.0.1:1/v1", "m", api_key="k")
        self.assertIn("local model preflight: empty content", err.getvalue())

    def test_start_local_eden_probe_model_false_skips_the_preflight(self):
        with (
            patch("eden_client.local.find_local_binary", return_value=self.root / "fake"),
            patch("eden_client.local.LocalEden") as local_class,
            patch("eden_client.model_probe.probe_local_model") as probe,
        ):
            local_class.return_value.endpoint.return_value = None
            started = start_local_eden(
                self.root / "data",
                user_id="u",
                session_id="s",
                model="m",
                model_base_url="http://127.0.0.1:1/v1",
                probe_model=False,
            )
        self.assertIsNone(started)
        probe.assert_not_called()

    def test_async_start_local_eden_returns_an_async_client_for_its_owned_child(self):
        async def start():
            return await start_local_eden_async(
                self.binary(), self.root / "async-data", user_id="u", session_id="s", client_options={"on_error": None}
            )

        started = asyncio.run(start())
        try:
            self.assertIsNotNone(started)
            self.assertIsInstance(started.client, AsyncEden)
            self.assertTrue(asyncio.run(started.client.health())["ok"])
            process = started.local._process
        finally:
            if started is not None:
                started.close()
        self.assertIsNotNone(process.poll())

    def test_concurrent_ready_reuse_and_shutdown(self):
        owner = self.owner()
        with concurrent.futures.ThreadPoolExecutor(max_workers=20) as pool:
            endpoints = list(pool.map(lambda _: owner.endpoint(), range(20)))
        self.assertIsNotNone(endpoints[0])
        self.assertTrue(all(e == endpoints[0] for e in endpoints))
        self.assertEqual(len((self.root / "starts").read_text().splitlines()), 1)
        process = owner._process
        url, token, generation = endpoints[0]
        with patch.dict(os.environ, {"HTTP_PROXY": "http://127.0.0.1:1", "ALL_PROXY": "http://127.0.0.1:1",
                                    "NO_PROXY": "", "no_proxy": ""}):
            client = EdenClient("u", "s", api_key=token, base_url=url, bypass_proxies=True, on_error=None)
            self.assertTrue(client.health()["ok"])
            (self.root / "redirect").touch()
            self.assertFalse(client.health()["ok"])
            self.assertFalse((self.root / "followed").exists())
        owner.failed(generation)
        self.assertEqual(owner.endpoint(), endpoints[0])
        owner.close()
        owner.close()
        self.assertIsNotNone(process.poll())
        self.assertIsNone(owner.endpoint())

    def test_restart_backoff_and_stale_failure(self):
        owner = self.owner("crash-after-ready")
        first = owner.endpoint()
        process = owner._process
        self.assertTrue(wait_for(lambda: process.poll() is not None))
        owner.failed(first[2])
        start = time.monotonic()
        self.assertIsNone(owner.endpoint())
        self.assertLess(time.monotonic() - start, 0.1)
        time.sleep(1.02)
        second = owner.endpoint()
        self.assertGreater(second[2], first[2])
        self.assertNotEqual(second[1], first[1])
        self.assertNotEqual(second[0], first[0])
        owner.failed(first[2])
        self.assertEqual(owner.endpoint(), second)

    def test_start_failures_and_timeout(self):
        for mode in ("never-ready", "garbage-port", "exit-before-ready", "garbage"):
            with self.subTest(mode=mode):
                owner = self.owner(mode, ready_timeout=0.15)
                start = time.monotonic()
                self.assertIsNone(owner.endpoint())
                self.assertLess(time.monotonic() - start, 1.5)
                self.assertIsNone(owner.endpoint())
        missing = LocalEden(self.root / "missing", self.root)
        self.owners.append(missing)
        self.assertIsNone(missing.endpoint())

    def test_kill_fallback(self):
        owner = self.owner("ignores-stdin")
        self.assertIsNotNone(owner.endpoint())
        process = owner._process
        start = time.monotonic()
        owner.close()
        self.assertLess(time.monotonic() - start, 5)
        self.assertIsNotNone(process.poll())

    def test_stdout_drains_after_ready(self):
        owner = self.owner("spam-stdout")
        url, token, _ = owner.endpoint()
        client = EdenClient("u", "s", api_key=token, base_url=url, bypass_proxies=True, on_error=None)
        self.assertTrue(client.health()["ok"])

    def test_crlf_ready(self):
        self.assertIsNotNone(self.owner("crlf").endpoint())

    def test_backoff_doubles_caps_resets_and_warns_once(self):
        owner = LocalEden(self.root / "missing", self.root)
        self.owners.append(owner)
        warnings = io.StringIO()
        with patch("eden_client.local.time.monotonic", return_value=100), contextlib.redirect_stderr(warnings):
            for delay in (1, 2, 4, 8, 16, 32, 60, 60):
                owner._failure("test problem")
                self.assertEqual(owner._retry_at, 100 + delay)
            owner._started = 1
            owner._failure("test problem")
            self.assertEqual(owner._retry_at, 101)
        self.assertEqual(warnings.getvalue().count("test problem"), 1)

    def test_log_rotation(self):
        log = self.root / "logs" / "eden.log"
        owner = self.owner("spam-stderr", log_path=log)
        self.assertIsNotNone(owner.endpoint())
        self.assertTrue(wait_for(lambda: Path(str(log) + ".1").exists()))
        time.sleep(0.1)
        owner.close()
        self.assertLessEqual(log.stat().st_size, 1024 * 1024)
        self.assertLessEqual(Path(str(log) + ".1").stat().st_size, 1024 * 1024)

    def test_environment_and_no_argv_or_warning_secrets(self):
        sources = self.root / "sources.json"
        names = ["CONNECTOR_TOKEN", "EDEN_LOCAL_TOKEN", "LD_PRELOAD", "PATH", "HTTP_PROXY", "OPENROUTER_API_KEY"]
        sources.write_text(json.dumps({"users": {"dev/u": [{"headers": [{"env": n} for n in names]}]}}))
        env = {n: "secret-" + n for n in names}
        env.update(UNRELATED_SECRET="never", PATH=os.defpath, HOME=str(self.root), **WINDOWS_ENV)
        owner = self.owner("dump-env", user_sources_file=sources, base_env=env)
        warnings = io.StringIO()
        with contextlib.redirect_stderr(warnings):
            endpoint = owner.endpoint()
        child = json.loads((self.root / "env").read_text())
        self.assertEqual(child["CONNECTOR_TOKEN"], env["CONNECTOR_TOKEN"])
        for name in ("UNRELATED_SECRET", "OPENROUTER_API_KEY", "HTTP_PROXY", "LD_PRELOAD"):
            self.assertNotIn(name, child)
        self.assertEqual(child["PATH"], os.defpath)
        self.assertEqual(child["EDEN_LOCAL_TOKEN"], endpoint[1])
        self.assertEqual(child["HOST"], "127.0.0.1")
        self.assertEqual(child["PORT"], "0")
        self.assertNotIn(endpoint[1], str(owner._process.args) + warnings.getvalue())
        self.assertEqual(owner._process.args, [str(self.binary())])

    def test_model_env_passthrough_options_win_over_base_env(self):
        env = {"EDEN_MODEL": "env-model", "EDEN_MODEL_BASE_URL": "http://env/v1",
               "OPENROUTER_API_KEY": "secret", "PATH": os.defpath, "HOME": str(self.root), **WINDOWS_ENV}
        owner = self.owner("dump-env", base_env=env, model="opt-model", model_api_key="k",
                           model_timeout_ms=90_000)
        self.assertIsNotNone(owner.endpoint())
        child = json.loads((self.root / "env").read_text())
        # The option wins where set; the owner's own variable carries the rest (D2109).
        self.assertEqual(child["EDEN_MODEL"], "opt-model")
        self.assertEqual(child["EDEN_MODEL_BASE_URL"], "http://env/v1")
        self.assertEqual(child["EDEN_MODEL_API_KEY"], "k")
        self.assertEqual(child["EDEN_MODEL_TIMEOUT_MS"], "90000")
        self.assertNotIn("OPENROUTER_API_KEY", child)
        # The share record's model fingerprint is the same resolved env, hashed (D2109).
        self.assertEqual(owner._model_env(), {"EDEN_MODEL": "opt-model", "EDEN_MODEL_API_KEY": "k",
                                             "EDEN_MODEL_BASE_URL": "http://env/v1",
                                             "EDEN_MODEL_TIMEOUT_MS": "90000"})
        sig = owner._model_sig()
        self.assertEqual([name for name, _ in sig],
                         ["EDEN_MODEL", "EDEN_MODEL_BASE_URL", "EDEN_MODEL_API_KEY", "EDEN_MODEL_TIMEOUT_MS"])
        self.assertTrue(all(len(h) == 64 and all(c in "0123456789abcdef" for c in h) for _, h in sig))

    def test_invalid_sources_forward_no_credentials(self):
        source = self.root / "broken"
        source.write_text("not json")
        owner = self.owner("dump-env", user_sources_file=source,
                           base_env={"CONNECTOR_TOKEN": "secret", **WINDOWS_ENV})
        self.assertIsNotNone(owner.endpoint())
        self.assertNotIn("CONNECTOR_TOKEN", json.loads((self.root / "env").read_text()))


    @unittest.skipUnless(sys.platform.startswith("linux"), "owner-exit process check")
    def test_shared_daemon_dies_when_owner_exits_before_record(self):
        binary = self.binary("slow-ready")
        share = self.root / "shared.json"
        script = ("from eden_client.local import start_local_eden; "
                  f"start_local_eden({str(binary)!r}, {str(self.root / 'data')!r}, user_id='u', session_id='s', "
                  f"share_path={str(share)!r})")
        helper = subprocess.Popen([sys.executable, "-c", script])
        child_pid = None
        try:
            starts = lambda: ((self.root / "starts").read_text().splitlines()
                              if (self.root / "starts").exists() else [])
            self.assertTrue(wait_for(starts))
            child_pid = int(starts()[0])
            helper.kill()
            helper.wait(timeout=2)
            self.assertFalse(share.exists())

            def gone():
                path = Path(f"/proc/{child_pid}/stat")
                try:
                    return not path.exists() or path.read_text().split()[2] == "Z"
                except (FileNotFoundError, ProcessLookupError):
                    return True

            self.assertTrue(wait_for(gone, timeout=5))
        finally:
            if helper.poll() is None:
                helper.kill()
                helper.wait()
            if child_pid and Path(f"/proc/{child_pid}").exists():
                with contextlib.suppress(ProcessLookupError):
                    os.kill(child_pid, signal.SIGKILL)

    @unittest.skipUnless(sys.platform.startswith("linux"), "owner-exit process check")
    def test_shared_daemon_survives_owner_exit_after_record(self):
        binary = self.binary()
        share = self.root / "shared.json"
        script = ("from eden_client.local import start_local_eden; "
                  f"start_local_eden({str(binary)!r}, {str(self.root / 'data')!r}, user_id='u', session_id='s', "
                  f"share_path={str(share)!r})")
        child_pid = None
        try:
            helper = subprocess.run([sys.executable, "-c", script], timeout=5)
            self.assertEqual(helper.returncode, 0)
            self.assertTrue(share.exists())
            child_pid = int((self.root / "starts").read_text().splitlines()[0])
            self.assertTrue(Path(f"/proc/{child_pid}").exists())
            self.assertIn("startup", json.loads(share.read_text()))

            attached = self.owner(share_path=share)
            self.assertIsNotNone(attached.endpoint())
            self.assertTrue(attached._attached)
            self.assertEqual(len((self.root / "starts").read_text().splitlines()), 1)
        finally:
            if child_pid and Path(f"/proc/{child_pid}").exists():
                with contextlib.suppress(ProcessLookupError):
                    os.kill(child_pid, signal.SIGTERM)

    @unittest.skipUnless(sys.platform.startswith("linux"), "SIGKILL and /proc check")
    def test_parent_sigkill_closes_lifetime_pipe(self):
        binary = self.binary()
        script = ("from eden_client.local import LocalEden; import time; "
                  f"e=LocalEden({str(binary)!r}, {str(self.root)!r}); "
                  "assert e.endpoint(); print(e._process.pid, flush=True); time.sleep(60)")
        helper = subprocess.Popen([sys.executable, "-c", script], stdout=subprocess.PIPE, text=True)
        child_pid = None
        try:
            child_pid = int(helper.stdout.readline())
            helper.kill()
            helper.wait(timeout=2)

            def gone():
                path = Path(f"/proc/{child_pid}/stat")
                try:
                    return not path.exists() or path.read_text().split()[2] == "Z"
                except (FileNotFoundError, ProcessLookupError):
                    return True

            self.assertTrue(wait_for(gone))
        finally:
            if helper.poll() is None:
                helper.kill()
                helper.wait()
            helper.stdout.close()
            if child_pid and Path(f"/proc/{child_pid}").exists():
                with contextlib.suppress(ProcessLookupError):
                    os.kill(child_pid, signal.SIGKILL)

    def test_source_paths_write_generated_config_and_conflict(self):
        home = self.root / "data"
        owner = LocalEden(self.root / "missing", home, source_paths=["notes", "~/docs/**/*.md"], source_exclude_dirs=["build"])
        owner.close()
        data = json.loads(next(home.glob("sources.generated.*.json")).read_text())
        self.assertEqual(data["sources"][0]["kind"], "file")
        self.assertEqual(data["sources"][0]["paths"], [str(Path("notes").resolve()), "~/docs/**/*.md"])
        self.assertEqual(data["sources"][0]["excludeDirs"], ["build"])
        bad = LocalEden(self.root / "missing", home, source_paths=["notes"], sources_file="other.json")
        self.assertIsNone(bad.endpoint())
        self.assertIn("cannot both", bad._config_error)
        bad.close()

    def test_source_paths_accepts_scalar_generator_and_preserves_symlink(self):
        home = self.root / "paths-data"
        owner = LocalEden(self.root / "missing", home, source_paths=(p for p in ["notes"]))
        data = json.loads(next(home.glob("sources.generated.*.json")).read_text())
        self.assertEqual(data["sources"][0]["paths"], [os.path.abspath("notes")])
        owner.close()
        link = self.root / "link"
        target = self.root / "target"
        target.mkdir()
        link.symlink_to(target, target_is_directory=True)
        linked = LocalEden(self.root / "missing", self.root / "link-data", source_paths=str(link))
        data = json.loads(next((self.root / "link-data").glob("sources.generated.*.json")).read_text())
        self.assertEqual(data["sources"][0]["paths"], [str(link)])
        linked.close()
        entry_home = self.root / "entry-data"
        with os.scandir(self.root) as entries:
            entry = next(entries)
        entered = LocalEden(self.root / "missing", entry_home, source_paths=[entry])
        data = json.loads(next(entry_home.glob("sources.generated.*.json")).read_text())
        self.assertEqual(data["sources"][0]["paths"], [entry.path])
        entered.close()
        invalid = LocalEden(self.root / "missing", self.root / "bad-data", source_paths=[None])
        self.assertIsNone(invalid.endpoint())
        invalid.close()
        nested = self.root / "a"
        nested.mkdir()
        target_dir = self.root / "b" / "dir"
        target_dir.mkdir(parents=True)
        inner = nested / "inner"
        inner.symlink_to(target_dir, target_is_directory=True)
        traversed = LocalEden(self.root / "missing", self.root / "traversal-data",
                              source_paths=[str(inner / ".." / "watched")])
        data = json.loads(next((self.root / "traversal-data").glob("sources.generated.*.json")).read_text())
        self.assertEqual(data["sources"][0]["paths"], [str(self.root / "a" / "watched")])
        traversed.close()
