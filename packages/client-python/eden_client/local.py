"""Fail-open owner of one local Eden process. The caller owns registration of ``close`` at exit."""

from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import signal
import shutil
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path
from typing import Mapping, Optional


def _path_text(value):
    """A filesystem path as text, or None for a non-path/blank value (`os.DirEntry` uses its real path)."""
    try:
        text = os.fsdecode(os.fspath(value))
    except (TypeError, ValueError):
        return None
    return text if text.strip() else None


def _absolute_watch_path(path):
    """Lexically absolute normalized path: symlink components stay logical, matching TypeScript `resolve`."""
    return os.path.abspath(os.path.expanduser(path))


_RUNTIME = frozenset("PATH SYSTEMROOT WINDIR COMSPEC PATHEXT TEMP TMP TMPDIR HOME USERPROFILE LOCALAPPDATA APPDATA "
                     "LANG LC_ALL LC_CTYPE TZ".split())
_LOG_CAP = 1024 * 1024


def _credential_names(value):
    if isinstance(value, dict):
        if set(value) == {"env"} and isinstance(value["env"], str):
            yield value["env"]
        for child in value.values():
            yield from _credential_names(child)
    elif isinstance(value, list):
        for child in value:
            yield from _credential_names(child)


def _allowed(name):
    upper = name.upper()
    return (upper not in _RUNTIME and upper not in {"HOST", "PORT", "PROXY", "OPENROUTER_API_KEY"}
            and not upper.endswith("_PROXY")
            and not upper.startswith(("EDEN_", "LD_", "DYLD_", "PYTHON", "BUN_", "NODE_")))


# The spawned Eden's own model configuration (D2109): the OpenAI-compatible endpoint its roles call.
# These are Eden's settings, not credentials — they pass through ``_allowed``'s ``EDEN_`` block on
# purpose, so an embedder whose agent runs on a local model gives its Eden the same.
# No kwarg of its own: an owner's role allowlist is inherited like the rest of the endpoint's env.
_MODEL_ENV = (
    "EDEN_MODEL",
    "EDEN_MODEL_BASE_URL",
    "EDEN_MODEL_API_KEY",
    "EDEN_MODEL_TIMEOUT_MS",
    "EDEN_EMBED_MODEL",
    "EDEN_EMBED_BASE_URL",
    "EDEN_EMBED_API_KEY",
    "EDEN_EMBED_TIMEOUT_MS",
    "EDEN_MODEL_ROLES",
    "EDEN_ENGINE_CONFIG",
    # Dense-geometry adapter weights: a file path, not a credential, part of the same model configuration.
    "EDEN_ADAPTER",
    # Extraction screen weights: same shape — a file path of model configuration, not a credential.
    "EDEN_SCREEN",
    # Operator observability: a boolean gate, never a credential — the daemon's asynchronous lanes are
    # invisible without it, and a trace the operator asked for on the spawning shell must reach the daemon.
    "EDEN_TRACE",
    # The in-process encoder (D2364, D2365): a model directory, the runtime's module path and the encoder's
    # query instruction — model configuration, never credentials.
    "EDEN_EMBED_ONNX",
    "EDEN_ORT_MODULE",
    "EDEN_EMBED_QUERY_PREFIX",
    "EDEN_RERANK_ONNX",
)


_HOLDER = (
    # Keeps the detached server's stdin pipe open past the spawning process's exit; dies with the server.
    # During startup it also watches the owner and the share record: a daemon whose owner died before
    # recording it would otherwise be detached forever, invisible to later attachers.
    "import os,sys,time\n"
    "child=int(sys.argv[1]);owner=int(sys.argv[2]);share=sys.argv[3];startup=sys.argv[4];deadline=float(sys.argv[5])\n"
    "win=sys.platform=='win32'\n"
    "if win:\n"
    " import ctypes\n"
    " k=ctypes.windll.kernel32\n"
    "def alive(p):\n"
    " if win:\n"
    "  h=k.OpenProcess(0x1000,False,p)\n"
    "  if not h:return False\n"
    "  code=ctypes.c_ulong()\n"
    "  ok=k.GetExitCodeProcess(h,ctypes.byref(code))\n"
    "  k.CloseHandle(h)\n"
    "  return bool(ok and code.value==259)\n"
    " try:\n"
    "  os.kill(p,0);return True\n"
    " except OSError:return False\n"
    " except Exception:return True\n"
    "def stop(p):\n"
    " if win:\n"
    "  h=k.OpenProcess(0x0001,False,p)\n"
    "  if h:\n"
    "   k.TerminateProcess(h,1);k.CloseHandle(h)\n"
    " else:\n"
    "  try:os.kill(p,15)\n"
    "  except Exception:pass\n"
    "  time.sleep(1)\n"
    "  if alive(p):\n"
    "   try:os.kill(p,9)\n"
    "   except Exception:pass\n"
    "def published():\n"
    " try:return startup in open(share,encoding='utf-8').read()\n"
    " except Exception:return False\n"
    "while time.time()<deadline:\n"
    " if published():break\n"
    " if not alive(owner):\n"
    "  if published():break\n"
    "  stop(child);sys.exit(0)\n"
    " time.sleep(.2)\n"
    "else:\n"
    " stop(child);sys.exit(0)\n"
    "while alive(child):time.sleep(60)\n"
)


def find_local_binary(env=None):
    """Find ``eden-local``: EDEN_LOCAL_BINARY, then PATH, then the standard per-user install location."""
    env = os.environ if env is None else env
    override = env.get("EDEN_LOCAL_BINARY")
    if override:
        # Keep the directory prefix: Path("./eden-local") would otherwise stringify as a bare PATH lookup.
        candidate = Path(os.path.abspath(override))
        try:
            return candidate if candidate.exists() else None
        except OSError:
            # Python 3.10 raises rather than returning false for some inaccessible parents. Let the supervisor
            # reach its ordinary fail-open startup error instead of raising from discovery.
            return candidate
    found = shutil.which("eden-local", path=env.get("PATH"))
    if found:
        return Path(found)
    names = ("eden-local.exe", "eden-local") if os.name == "nt" else ("eden-local",)
    homes = []
    if os.name == "nt" and env.get("LOCALAPPDATA"):
        homes.append(Path(env["LOCALAPPDATA"]) / "Programs" / "eden" / "bin")
    if env.get("HOME"):
        homes.append(Path(env["HOME"]) / ".local" / "bin")
    for directory in homes:
        for name in names:
            candidate = directory / name
            try:
                if candidate.exists():
                    return candidate
            except OSError:
                continue
    return None


class LocalEden:
    """Serialize startup/restarts; each successful endpoint carries a fresh generation and token.

    ``share_path`` is for agents whose events each run in their own process (Claude Code's hooks):
    the first process starts a detached server (a tiny holder keeps its lifetime pipe open), writes
    the endpoint there, and every later process attaches to it instead of spawning a fresh Eden —
    which would lose the session state (delivered packets, checked parties) the check depends on.
    """

    def __init__(self, binary, data_dir, *, sources_file=None, source_paths=None, source_exclude_dirs=None, user_sources_file=None, log_path=None,
                 base_env: Optional[Mapping[str, str]] = None, ready_timeout=10.0, share_path=None,
                 model=None, model_base_url=None, model_api_key=None, model_timeout_ms=None,
                 embed_model=None, embed_base_url=None, embed_api_key=None, embed_timeout_ms=None):
        # One executable path, or an argv-style command (the TypeScript owner's command form). Keep the single
        # path in its historical string form; `_command` is always the argv list handed to subprocess.
        self._binary = [str(part) for part in binary] if isinstance(binary, (list, tuple)) else str(binary)
        self._command = self._binary if isinstance(self._binary, list) else [self._binary]
        self._home = str(data_dir)
        self._config_error = None
        if source_exclude_dirs is not None:
            if isinstance(source_exclude_dirs, (str, os.PathLike)):
                source_exclude_dirs = [source_exclude_dirs]
            try:
                exclude_dirs = list(source_exclude_dirs)
            except TypeError:
                exclude_dirs = [source_exclude_dirs]
            exclude_dirs = [os.fsdecode(d).strip() if isinstance(d, os.PathLike) else d.strip() if isinstance(d, str) else d for d in exclude_dirs]
            if any(not isinstance(d, str) or not d.strip() or "/" in d or "\\" in d for d in exclude_dirs):
                self._config_error = "source_exclude_dirs must be directory names, not paths"
            elif source_paths is None and exclude_dirs:
                self._config_error = "source_exclude_dirs requires source_paths"
        else:
            exclude_dirs = []
        if source_paths is not None and self._config_error is None:
            if sources_file is not None:
                self._config_error = "sources_file and source_paths cannot both be set"
            else:
                if isinstance(source_paths, (str, os.PathLike)):
                    source_paths = [source_paths]
                try:
                    paths = list(source_paths)
                except TypeError:
                    paths = []
                texts = [_path_text(p) for p in paths]
                if not paths or any(p is None for p in texts):
                    self._config_error = "source_paths must be non-empty paths"
                else:
                    try:
                        home = Path(self._home)
                        home.mkdir(parents=True, exist_ok=True)
                        absolute = [p if p.startswith("~") else _absolute_watch_path(p) for p in texts]
                        source = {"kind": "file", "id": "local-files", "description": "Local files", "paths": absolute}
                        if exclude_dirs:
                            source["excludeDirs"] = exclude_dirs
                        payload = json.dumps({"sources": [source]}, indent=2) + "\n"
                        digest = hashlib.sha256(payload.encode()).hexdigest()[:12]
                        out = home / f"sources.generated.{digest}.json"
                        if not out.exists() or out.read_text() != payload:
                            tmp = out.with_name(f"{out.name}.{os.getpid()}.{secrets.token_hex(4)}.tmp")
                            tmp.write_text(payload)
                            os.chmod(tmp, 0o600)
                            os.replace(tmp, out)
                        sources_file = str(out)
                    except Exception:
                        self._config_error = "source_paths could not be written under home"
                        sources_file = None
        if self._config_error is not None:
            sources_file = None
        self._sources = sources_file
        self._users = user_sources_file
        self._log_path = Path(log_path) if log_path else None
        self._env = dict(os.environ if base_env is None else base_env)
        # The spawned Eden's model roles (D2109): each kwarg wins over the owner's own variable of
        # the EDEN_MODEL_* name, which is inherited when no kwarg is given.
        self._model = {
            "EDEN_MODEL": model,
            "EDEN_MODEL_BASE_URL": model_base_url,
            "EDEN_MODEL_API_KEY": model_api_key,
            "EDEN_MODEL_TIMEOUT_MS": None if model_timeout_ms is None else str(model_timeout_ms),
            "EDEN_EMBED_MODEL": embed_model,
            "EDEN_EMBED_BASE_URL": embed_base_url,
            "EDEN_EMBED_API_KEY": embed_api_key,
            "EDEN_EMBED_TIMEOUT_MS": None if embed_timeout_ms is None else str(embed_timeout_ms),
        }
        self._timeout = max(0.01, min(float(ready_timeout), 10.0))
        self._lock = threading.Lock()
        self._process = None
        self._threads = []
        self._endpoint = None
        self._generation = 0
        self._closed = False
        self._retry_at = 0.0
        self._backoff = 1.0
        self._started = 0.0
        self._warned = set()
        self._share = Path(share_path) if share_path else None
        self._attached = False
        self._startup = None

    def _warn(self, problem):
        if problem not in self._warned:
            self._warned.add(problem)
            try:
                print(f"[eden] local server: {problem}", file=sys.stderr)
            except Exception:
                pass

    def _child_env(self, token):
        env = {k: v for k, v in self._env.items() if k in _RUNTIME}
        if self._users:
            try:
                with open(self._users, encoding="utf-8") as source:
                    names = set(_credential_names(json.load(source)))
                for name in names:
                    if _allowed(name) and name in self._env:
                        env[name] = self._env[name]
            except Exception:
                pass
        env.update(self._model_env())
        env.update(EDEN_LOCAL="1", EDEN_LOCAL_TOKEN=token, HOST="127.0.0.1", PORT="0", EDEN_HOME=self._home)
        for key, value in (("EDEN_SOURCES_FILE", self._sources), ("EDEN_USER_SOURCES_FILE", self._users)):
            if value:
                env[key] = str(value)
        return env

    def _stdout(self, pipe, ready, result):
        total = 0
        line = bytearray()
        try:
            while True:
                chunk = os.read(pipe.fileno(), 4096)
                if not chunk:
                    return
                if ready.is_set():
                    continue
                for byte in chunk:
                    total += 1
                    if total > 65536 or len(line) > 1024:
                        result.append(None)
                        ready.set()
                        break
                    if byte == 10:
                        match = re.fullmatch(rb"EDEN_LOCAL_READY ([0-9]{1,5})\r?", line)
                        if match:
                            port = int(match[1])
                            result.append(port if 1 <= port <= 65535 else None)
                            ready.set()
                            break
                        line.clear()
                    else:
                        line.append(byte)
        except Exception:
            pass
        finally:
            if not ready.is_set():
                result.append(None)
                ready.set()
            pipe.close()

    def _stderr(self, pipe):
        log = None
        try:
            path = self._log_path
            path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            for existing in (path, Path(str(path) + ".1")):
                if existing.exists() and existing.stat().st_size > _LOG_CAP:
                    with open(existing, "r+b") as old:
                        old.truncate(_LOG_CAP)
            log = open(path, "ab")
            while True:
                chunk = os.read(pipe.fileno(), 8192)
                if not chunk:
                    break
                if log.tell() + len(chunk) > _LOG_CAP:
                    log.close()
                    os.replace(path, str(path) + ".1")
                    log = open(path, "wb")
                log.write(chunk)
                log.flush()
        except Exception:
            # Even an unwritable log must not block the child's stderr pipe.
            try:
                while os.read(pipe.fileno(), 8192):
                    pass
            except Exception:
                pass
        finally:
            if log is not None:
                log.close()
            pipe.close()

    def _stop(self):
        process = self._process
        self._process = None
        self._endpoint = None
        self._attached = False
        if process is None:
            return
        if self._share is not None and process.poll() is None:
            return  # a shared server outlives this process by design
        try:
            process.stdin.close()
            try:
                process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                process.terminate()
                try:
                    process.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=0.5)
        except Exception:
            try:
                process.kill()
                process.wait(timeout=0.5)
            except Exception:
                pass
        for thread in self._threads:
            thread.join(timeout=0.1)
        self._threads = []

    def _failure(self, problem):
        if self._started and time.monotonic() - self._started >= 60:
            self._backoff = 1.0
        self._stop()
        self._retry_at = time.monotonic() + self._backoff
        self._backoff = min(60.0, self._backoff * 2)
        self._warn(problem)

    def _model_env(self):
        """The model env the spawned child gets; shared-server records fingerprint it too (D2109)."""
        out = {}
        for name in _MODEL_ENV:
            given = self._model.get(name)
            value = given if given is not None else self._env.get(name)
            if value:
                out[name] = str(value)
        return out

    def _model_sig(self):
        """[name, hash] pairs over the resolved model env — the share record must not carry the key."""
        out = []
        for name, value in self._model_env().items():
            # Weight and engine-config files are edited in place while their owner iterates: the path alone cannot
            # fingerprint them, so the file's mtime and size ride in the hash as the sources' do.
            material = value
            if name in ("EDEN_ADAPTER", "EDEN_ENGINE_CONFIG", "EDEN_SCREEN"):
                try:
                    st = Path(value).expanduser().resolve().stat()
                    material = f"{value}:{st.st_mtime_ns}:{st.st_size}"
                except Exception:
                    material = f"{value}:missing"
            out.append([name, hashlib.sha256(material.encode()).hexdigest()])
        return out

    def _sources_sig(self):
        """The configured source files' identity: a server started before they existed/changed is stale."""
        sig = []
        for p in (self._sources or str(Path(self._home) / "sources.json"), self._users):
            if not p:
                continue
            try:
                st = Path(p).expanduser().resolve().stat()
                sig.append([str(p), st.st_mtime_ns, st.st_size])
            except Exception:
                sig.append([str(p), None, None])
        return sig

    def _attach(self):
        """A live shared server recorded by an earlier process, else None (and the stale file removed).

        A recorded daemon that predates the current source configuration is stopped and replaced,
        else new sessions would keep attaching to a server that knows no sources. Its pid is only
        signalled when it answered healthz — the file pairs pid with the server, so the pid is still
        that daemon's (a recycled dead pid belongs to something else and is left alone)."""
        try:
            data = json.loads(self._share.read_text())
            url, token, generation = str(data["url"]), str(data["token"]), str(data["generation"])
        except Exception:
            return None
        stale = (data.get("sources", []) != self._sources_sig()
                 # A record written before model settings existed reads as model-free; it is stale
                 # when the owner has model settings now.
                 or data.get("model", []) != self._model_sig())
        try:
            # Bypass proxies: some environments route loopback through a refusing HTTP proxy.
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            req = urllib.request.Request(f"{url}/healthz", headers={"Authorization": f"Bearer {token}"})
            with opener.open(req, timeout=2) as resp:
                if resp.status != 200:
                    raise ValueError(f"healthz answered {resp.status}")
        except Exception:
            try:
                self._share.unlink(missing_ok=True)
            except Exception:
                pass
            return None
        if stale:
            try:
                os.kill(int(data["pid"]), signal.SIGTERM)
            except Exception:
                pass
            try:
                self._share.unlink(missing_ok=True)
            except Exception:
                pass
            return None
        self._attached = True
        self._endpoint = (url, token, generation)
        return self._endpoint

    def _write_share(self):
        try:
            self._share.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            tmp = self._share.with_name(self._share.name + ".tmp")
            # Created mode 0o600 at open: the record carries the bearer token, and a default-mode
            # window before chmod would expose it (the model fingerprint is hashed, not a secret).
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            try:
                os.write(fd, json.dumps({"url": self._endpoint[0], "token": self._endpoint[1],
                                        "pid": self._process.pid, "generation": self._endpoint[2],
                                        "sources": self._sources_sig(), "model": self._model_sig(),
                                        "startup": self._startup}).encode())
            finally:
                os.close(fd)
            os.chmod(tmp, 0o600)
            tmp.replace(self._share)
        except Exception:
            pass

    def _spawn_shared(self, token, startup, deadline):
        """Spawn detached: stderr appends to the log file (no pipe to block on), and a holder process
        keeps the lifetime pipe's write end open past this process's exit, dying with the server."""
        err = None
        if self._log_path:
            try:
                self._log_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                err = open(self._log_path, "ab")
            except Exception:
                err = None
        rfd, wfd = os.pipe()
        try:
            env = self._child_env(token)
            # The share file's directory is the daemon's durable home (D1994).
            env["EDEN_LOCAL_STATE_DIR"] = str(self._share.parent)
            proc = subprocess.Popen(
                self._command, stdin=rfd, stdout=subprocess.PIPE,
                stderr=err if err is not None else subprocess.DEVNULL,
                close_fds=True, env=env, start_new_session=True,
            )
        except Exception:
            os.close(wfd)
            if err is not None:
                err.close()
            raise
        os.close(rfd)
        try:
            if sys.platform == "win32":  # pass_fds is POSIX-only; the holder inherits the handle
                os.set_inheritable(wfd, True)
                subprocess.Popen(
                    [sys.executable, "-c", _HOLDER, str(proc.pid), str(os.getpid()), str(self._share),
                     startup, str(deadline)],
                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL, close_fds=False)
            else:
                subprocess.Popen(
                    [sys.executable, "-c", _HOLDER, str(proc.pid), str(os.getpid()), str(self._share),
                     startup, str(deadline)],
                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL, close_fds=True, pass_fds=(wfd,),
                    start_new_session=True)
        finally:
            os.close(wfd)
        return proc

    def endpoint(self):
        """Return ``(loopback URL, bearer token, generation)`` or None, never an exception."""
        with self._lock:
            try:
                if self._closed:
                    return None
                if self._config_error is not None:
                    self._warn(self._config_error)
                    return None
                if self._process is not None:
                    if self._process.poll() is None:
                        return self._endpoint
                    self._failure("child exited")
                if self._attached:
                    return self._endpoint
                # Cross-process attach-or-spawn is one locked section, or two first owners race and
                # orphan a daemon: <share>.lock, O_EXCL, with the holder's pid; a dead or unreadable
                # holder's lock is reaped. Held for the whole probe+spawn below.
                locked = self._share_lock(time.monotonic() + self._timeout) if self._share is not None else False
                try:
                    if self._share is not None:
                        attached = self._attach()
                        if attached is not None:
                            return attached
                    # The spawn backoff gates spawning only — a fresh record another owner wrote is
                    # still attached above.
                    if time.monotonic() < self._retry_at:
                        return None
                    self._started = 0.0
                    if sys.platform == "darwin":
                        # A plugin installed by Finder/ditto keeps the download's quarantine xattr, and the kernel
                        # refuses exec of an unsigned quarantined binary (EPERM); stripping it is harmless otherwise.
                        try:
                            subprocess.run(["xattr", "-d", "com.apple.quarantine", self._command[0]],
                                           capture_output=True, timeout=10)
                        except (OSError, subprocess.TimeoutExpired):
                            pass
                    token = secrets.token_urlsafe(32)
                    if self._share is None:
                        self._process = subprocess.Popen(
                            self._command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE if self._log_path else subprocess.DEVNULL,
                            close_fds=True, env=self._child_env(token),
                        )
                    else:
                        self._startup = secrets.token_hex(8)
                        self._process = self._spawn_shared(
                            token, self._startup, time.time() + self._timeout + 15
                        )
                    ready, result = threading.Event(), []
                    thread = threading.Thread(target=self._stdout, args=(self._process.stdout, ready, result), daemon=True)
                    self._threads = [thread]
                    if self._log_path and self._share is None:
                        self._threads.append(threading.Thread(target=self._stderr, args=(self._process.stderr,), daemon=True))
                    for worker in self._threads:
                        worker.start()
                    ready.wait(self._timeout)
                    if not result or result[0] is None or self._process.poll() is not None:
                        self._process.kill()
                        self._failure("child did not become ready")
                        return None
                    self._generation += 1
                    self._started = time.monotonic()
                    port = result[0]
                    # A shared daemon's generation must be unique across processes' restarts, or a
                    # long-lived attacher's client cache would keep a replaced daemon's endpoint.
                    generation = (f"{self._generation}:{secrets.token_hex(8)}" if self._share is not None
                                  else self._generation)
                    self._endpoint = (f"http://127.0.0.1:{port}", token, generation)
                    if self._share is not None:
                        self._write_share()
                    return self._endpoint
                finally:
                    if locked:
                        try:
                            Path(str(self._share) + ".lock").unlink(missing_ok=True)
                        except Exception:
                            pass
            except Exception:
                self._failure("could not start child")
                return None

    def _share_lock(self, deadline):
        """The cross-process spawn lock (<share>.lock): O_EXCL with the holder's pid, reaped when the
        holder is dead or the file unreadable; False after the deadline — fail-open, never a hang."""
        lock = Path(str(self._share) + ".lock")
        try:
            lock.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        except Exception:
            pass
        while time.monotonic() < deadline:
            try:
                fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
                try:
                    os.write(fd, str(os.getpid()).encode())
                finally:
                    os.close(fd)
                return True
            except FileExistsError:
                stale = True
                try:
                    os.kill(int(lock.read_text().strip()), 0)
                    stale = False  # a live holder (or one we may not signal): wait for it
                except ProcessLookupError:
                    stale = True
                except Exception:
                    stale = True  # unreadable or half-written
                if stale:
                    try:
                        lock.unlink(missing_ok=True)
                    except Exception:
                        pass
                    continue
                time.sleep(0.05)
            except Exception:
                return False
        return False

    def failed(self, generation):
        """A failed connection prompts a poll, not termination of a live child."""
        try:
            with self._lock:
                if generation == self._generation and self._process is not None and self._process.poll() is not None:
                    self._failure("child exited")
                if self._share is not None:
                    self._attached = False  # the next endpoint() call re-probes the recorded server
        except Exception:
            pass

    def close(self):
        """Close the lifetime pipe, then terminate/kill an uncooperative child. Safe for atexit."""
        try:
            with self._lock:
                self._closed = True
                self._stop()
        except Exception:
            pass


class StartedLocalEden:
    """The one-call embedded owner's pair: the ready client plus the child supervisor."""

    def __init__(self, client, local):
        self.client = client
        self.local = local

    def close(self):
        """Close the owned child. Safe to call more than once."""
        self.local.close()


def start_local_eden(
    binary,
    data_dir=None,
    *,
    user_id,
    session_id,
    client_options=None,
    probe_model=True,
    map_ids=False,
    **local_options,
):
    """Start or attach the owned sidecar and return ``StartedLocalEden``, or None fail-open.

    ``binary``/``data_dir`` and the keyword options are ``LocalEden``'s. With one positional argument it is
    ``data_dir`` and the binary is discovered (``EDEN_LOCAL_BINARY``, PATH, then the install location). ``client_options`` is the
    extra fail-open ``EdenClient`` behavior (``timeout_s``, ``default_wait_ms``, ``on_error``). The
    endpoint, bearer token and ids are owned here, as are the loopback transport's proxy bypass.
    Ids are Eden ids unless ``map_ids=True``, which maps application ids with ``eden_id``; do not enable that for
    ids already mapped before the option existed. When the Eden model is configured, ``probe_model`` preflights it
    once and reports problems on stderr without failing closed.
    """
    from eden_client import EdenClient, eden_id
    from eden_client.model_probe import probe_local_model

    if data_dir is None:
        data_dir = binary
        binary = None
    if binary is None:
        binary = find_local_binary()
        if binary is None:
            # stderr, as the supervisor's other startup problems use: fail-open means even
            # `python -W error` must not turn this diagnostic into an exception.
            print(
                "eden-local: no binary found on PATH or in the standard install location; "
                "install one from https://github.com/Knihalani/Eden/releases/latest or set EDEN_LOCAL_BINARY",
                file=sys.stderr,
            )
            return None
    if probe_model:
        base_env = local_options.get("base_env")
        env = os.environ if base_env is None else base_env

        def model_value(env_name, kwarg):
            given = local_options.get(kwarg)
            value = given if given is not None else env.get(env_name)
            return str(value) if value else None

        model = model_value("EDEN_MODEL", "model")
        model_base_url = model_value("EDEN_MODEL_BASE_URL", "model_base_url")
        if model and model_base_url:
            api_key = model_value("EDEN_MODEL_API_KEY", "model_api_key")

            def probe_in_background():
                try:
                    probe = probe_local_model(model_base_url, model, api_key=api_key)
                except Exception:
                    return
                if probe["problems"]:
                    print("eden-local: local model preflight: " + "; ".join(probe["problems"]), file=sys.stderr)

            threading.Thread(target=probe_in_background, daemon=True).start()
    local = LocalEden(binary, data_dir, **local_options)
    endpoint = local.endpoint()
    if endpoint is None:
        local.close()
        return None
    url, token, _generation = endpoint
    options = dict(client_options or {})
    for owned in ("api_key", "base_url", "user_id", "session_id", "tenant_id", "bypass_proxies"):
        options.pop(owned, None)
    client = EdenClient(
        user_id=eden_id(user_id) if map_ids else user_id,
        session_id=eden_id(session_id) if map_ids else session_id,
        api_key=token,
        base_url=url,
        bypass_proxies=True,
        **options,
    )
    return StartedLocalEden(client, local)
