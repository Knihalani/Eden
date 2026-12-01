"""Preflight an OpenAI-compatible model endpoint before embedding Eden against it.

Mirrors ``probeLocalModel`` in the TypeScript SDK: answer whether chat returns visible content and whether JSON
mode returns parseable JSON. Never throws and never returns response free text, so diagnostics cannot leak prompt
or model output into logs.
"""

from __future__ import annotations

import json
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Optional
from urllib.parse import urlsplit, urlunsplit


def _endpoint(base_url: str) -> Optional[str]:
    try:
        parts = urlsplit(base_url)
        if parts.scheme not in ("http", "https") or not parts.netloc:
            return None
        path = parts.path.rstrip("/") + "/chat/completions"
        return urlunsplit((parts.scheme, parts.netloc, path, parts.query, ""))
    except Exception:
        return None


class _RedirectWithoutCredentials(urllib.request.HTTPRedirectHandler):
    """Follow explicit method-preserving redirects, never forwarding the bearer across origins."""

    def http_error_308(self, req, fp, code, msg, headers):
        # Python 3.10's urllib has no permanent-redirect handler, so 308 otherwise never reaches redirect_request.
        return self.http_error_307(req, fp, code, msg, headers)

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if code not in (307, 308):
            return None
        newheaders = dict(req.headers)
        if urllib.parse.urlsplit(req.full_url).netloc != urllib.parse.urlsplit(newurl).netloc:
            newheaders.pop("Authorization", None)
        return urllib.request.Request(
            newurl,
            data=req.data,
            headers=newheaders,
            method=req.get_method(),
            origin_req_host=req.origin_req_host,
            unverifiable=True,
        )


class _NoAmbientProxy(urllib.request.ProxyHandler):
    # An explicit empty handler suppresses build_opener's ambient-proxy default.
    pass


_OPENER = urllib.request.build_opener(_NoAmbientProxy({}), _RedirectWithoutCredentials)


def _chat(url: str, model: str, api_key: Optional[str], timeout_s: float, messages: List[Dict[str, str]],
          json_mode: bool) -> Dict[str, Any]:
    started = time.monotonic()
    body: Dict[str, Any] = {
        "model": model,
        "messages": messages,
        "temperature": 0,
        "max_tokens": 96,
    }
    if json_mode:
        body["response_format"] = {"type": "json_object"}
    headers = {"content-type": "application/json"}
    if api_key:
        headers["authorization"] = "Bearer " + api_key
    req = urllib.request.Request(url, data=json.dumps(body).encode(), headers=headers, method="POST")
    try:
        with _OPENER.open(req, timeout=timeout_s) as res:
            data = res.read().decode("utf-8")
            try:
                parsed = json.loads(data)
            except Exception:
                parsed = None
            return {"status": res.status, "body": parsed, "latency_ms": (time.monotonic() - started) * 1000}
    except urllib.error.HTTPError as e:
        return {"status": e.code, "body": None, "latency_ms": (time.monotonic() - started) * 1000}
    except Exception as e:
        timed_out = isinstance(e, TimeoutError) or "timed out" in str(e).lower()
        return {
            "status": 0,
            "body": None,
            "latency_ms": (time.monotonic() - started) * 1000,
            "error": f"no answer within {int(timeout_s * 1000)} ms" if timed_out else "cannot reach the endpoint",
        }


def _reject_constant(value: str) -> None:
    raise ValueError(value)


def _first_message(body: Any) -> Optional[Dict[str, Any]]:
    try:
        message = body.get("choices", [])[0].get("message")
        return message if isinstance(message, dict) else None
    except Exception:
        return None


def _reasoning(message: Dict[str, Any]) -> str:
    for key in ("reasoning", "reasoning_content", "thinking"):
        value = message.get(key)
        if isinstance(value, str):
            return value
    return ""


def probe_local_model(base_url: str, model: str, *, api_key: Optional[str] = None,
                      timeout_s: float = 20.0) -> Dict[str, Any]:
    """Probe one endpoint and return a content-free result dictionary.

    Keys: ``ok``, ``latency_ms``, ``content``, ``reasoning_only``, ``json``, ``json_mode_rejected`` and
    ``problems``. A local reasoning model that spends its small budget on hidden reasoning is reported with the
    instruct-model fix rather than mistaken for a working endpoint.
    """
    problems: List[str] = []
    url = _endpoint(base_url)
    if not url:
        return {"ok": False, "latency_ms": 0.0, "content": False, "reasoning_only": False, "json": None,
                "json_mode_rejected": False, "problems": ["model endpoint is not an http(s) URL"]}
    timeout_s = max(1.0, float(timeout_s))
    simple = _chat(url, model, api_key, timeout_s, [
        {"role": "system", "content": "You are concise."},
        {"role": "user", "content": "Reply with exactly: yes"},
    ], False)
    message = _first_message(simple.get("body"))
    text = message.get("content", "").strip() if message and isinstance(message.get("content"), str) else ""
    reasoning = _reasoning(message) if message else ""
    content = bool(text)
    reasoning_only = not content and bool(reasoning)
    if simple.get("error"):
        problems.append("model endpoint: " + simple["error"])
    elif simple.get("status") != 200:
        problems.append(f"model endpoint returned HTTP {simple.get('status')} for a chat probe")
    elif not message:
        problems.append("model endpoint returned no chat choice")
    elif reasoning_only:
        problems.append(
            "the model spent the probe budget on hidden reasoning and returned no content; use an instruct/"
            "non-thinking variant (qwen3: qwen3:4b-instruct or another instruct tag) or disable reasoning at the endpoint"
        )
    elif not content:
        problems.append("the model returned empty content")

    json_ok = None
    json_mode_rejected = False
    if content:
        structured = _chat(url, model, api_key, timeout_s, [
            {"role": "system", "content": "Return only a JSON object."},
            {"role": "user", "content": 'Return exactly {"ok":true}'},
        ], True)
        structured_message = _first_message(structured.get("body"))
        structured_text = (structured_message or {}).get("content")
        if structured.get("status") == 400:
            json_mode_rejected = True
            problems.append(
                "the endpoint rejects response_format json_object; Eden retries without it, but cards and checks may be less reliable"
            )
        elif structured.get("error"):
            problems.append("model endpoint JSON probe: " + structured["error"])
        elif structured.get("status") != 200:
            problems.append(f"model endpoint returned HTTP {structured.get('status')} for a JSON probe")
        elif not isinstance(structured_text, str):
            problems.append("the JSON probe returned no content")
        else:
            try:
                json_ok = isinstance(json.loads(structured_text, parse_constant=_reject_constant), dict)
            except Exception:
                json_ok = False
            if not json_ok:
                problems.append("the model did not return parseable JSON in JSON mode")

    return {
        "ok": content and not reasoning_only,
        "latency_ms": round(float(simple.get("latency_ms", 0.0)), 1),
        "content": content,
        "reasoning_only": reasoning_only,
        "json": json_ok,
        "json_mode_rejected": json_mode_rejected,
        "problems": problems,
    }
