"""PoC C: what a context layer saves by owning the window of a real agent session.

Replays SWE-agent trajectories (nebius/SWE-agent-trajectories, CC-BY-4.0). At each model call the agent sends the
whole history. Policies rewrite the window; a prompt cache (Anthropic-style multipliers) prices each call by the
longest common prefix with the previous call. Page faults: a later agent action names a salient token that only a
paged-out observation held (proxy for 'the agent needed something we removed').

Usage: python window_cost.py N_TRAJ
"""

import os

ROOT = os.environ.get("EDEN_POC_DATA", "poc-data")

import hashlib
import json
import re
import sys

import pyarrow.parquet as pq
from transformers import AutoTokenizer

N = int(sys.argv[1]) if len(sys.argv) > 1 else 300
WRITE, READ = 1.25, 0.10  # cache write / read multipliers on the base input price (1.0)
tok = AutoTokenizer.from_pretrained("Qwen/Qwen2.5-1.5B-Instruct")

t = pq.read_table(
    ROOT + "/data/swe/train0.parquet", columns=["trajectory", "target", "instance_id"]
)
rows = [r for r in t.to_pylist() if len(r["trajectory"]) >= 21][:N]  # sessions with >= 10 agent steps

SAL = re.compile(r"[\w./-]*[/_.][\w./-]{3,}|[A-Za-z]\w*[A-Z]\w{3,}|\w{10,}")


def salient(text):
    return {m for m in SAL.findall(text or "") if len(m) >= 6 and not m.isdigit()}


def ntok(s, cache={}):
    h = hashlib.md5(s.encode()).hexdigest()
    if h not in cache:
        cache[h] = len(tok.encode(s))
    return cache[h]


def command(ai_text):
    m = re.findall(r"```\n?(.*?)\n?```", ai_text or "", re.S)
    return m[-1].strip() if m else ""


def stub(obs_cmd, text, smart):
    lines = (text or "").count("\n") + 1
    s = f"[output of `{obs_cmd[:60]}` paged out by the context layer: {lines} lines]"
    if smart:  # keep the observation's most specific names, so the agent can still refer to them
        keys = sorted(salient(text), key=lambda x: (-len(x), x))[:8]
        if keys:
            s += " names: " + ", ".join(keys)
    return s


def capped(text, cap):
    ids = tok.encode(text or "")
    if len(ids) <= cap:
        return text
    head, tail = tok.decode(ids[: int(cap * 0.7)]), tok.decode(ids[-int(cap * 0.2) :])
    keys = sorted(salient(tok.decode(ids[int(cap * 0.7) : -int(cap * 0.2)])), key=lambda x: (-len(x), x))[:10]
    return f"{head}\n[... {len(ids) - cap} tokens held by the context layer; names: {', '.join(keys)} ...]\n{tail}"


def capped_q(text, cap, intent):
    """Admission by intent: keep the lines that share the most words with what the agent said it was doing (its
    message that issued the command), plus the first lines, in document order, up to `cap` tokens."""
    lines = (text or "").split("\n")
    if len(tok.encode(text or "")) <= cap:
        return text
    iw = set(w for w in re.findall(r"[a-z_][a-z0-9_]{2,}", (intent or "").lower()))
    scored = []
    for k, ln in enumerate(lines):
        lw = set(re.findall(r"[a-z_][a-z0-9_]{2,}", ln.lower()))
        scored.append((len(lw & iw) + (2 if k < 3 else 0) + (1 if re.search(r"error|exception|traceback|fail", ln, re.I) else 0), k))
    keep, used = set(), 0
    for sc, k in sorted(scored, key=lambda x: (-x[0], x[1])):
        c = ntok(lines[k]) + 1
        if used + c > cap:
            continue
        keep.add(k)
        used += c
    out, gap = [], 0
    for k, ln in enumerate(lines):
        if k in keep:
            if gap:
                out.append(f"[... {gap} lines held ...]")
                gap = 0
            out.append(ln)
        else:
            gap += 1
    if gap:
        out.append(f"[... {gap} lines held ...]")
    return "\n".join(out)


def simulate(traj, policy, keep=5, batch=10, smart=False, cap=0, qcap=False, hook=False, wasted=False):
    """Returns (cost, tokens_sent, calls, faults, pagebacks_tokens).

    hook: the layer sits behind host hooks, so it cannot rewrite history. A fault is served by appending the held
    observation to the faulting step's tool result (transform_tool_result / updatedToolOutput): append-only, no cache
    break, but the text now sits in the window twice. wasted: also charge the faulting step as one wasted call."""
    msgs = [(m["role"], m["text"] or m["system_prompt"] or "") for m in traj]
    sys_and_issue = msgs[:2]
    steps = []  # (ai_text, observation_text)
    rest = msgs[2:]
    for i in range(0, len(rest) - 1, 2):
        if rest[i][0] == "ai" and rest[i + 1][0] == "user":
            steps.append((rest[i][1], rest[i + 1][1]))
    prev = []
    cost = sent = faults = pageback = 0
    calls = 0
    masked_upto = 0  # observations [0, masked_upto) are stubs
    restored = set()
    attached = {}  # hook mode: step -> observations appended to its tool result
    for k in range(len(steps) + 1):
        # the window before the agent's (k)th action: system, issue, steps[0:k]
        if policy in ("mask", "mask_batched"):
            target = max(0, k - keep)
            if policy == "mask":
                masked_upto = target
            elif target - masked_upto >= batch:
                masked_upto = target
        window = list(sys_and_issue)
        for j in range(k):
            ai, obs = steps[j]
            window.append(("ai", ai))
            if j < masked_upto and j not in restored:
                window.append(("user", stub(command(ai), obs, smart)))
            elif cap and j not in restored:
                window.append(("user", capped_q(obs, cap, ai) if qcap else capped(obs, cap)))
            else:
                window.append(("user", obs))
            for h in attached.get(j, []):
                window.append(("user", steps[h][1]))
        if k < len(steps) and (policy not in ("full", "full_nocache") or cap):
            # page fault: the next action names something only a stubbed observation held
            visible = set()
            for _, txt in window:
                visible |= salient(txt)
            need = salient(steps[k][0]) - visible
            lim = k if cap else min(masked_upto, k)
            held = {h for hs in attached.values() for h in hs}
            hit = [j for j in range(lim) if j not in restored and j not in held and need & salient(steps[j][1])]
            if hit and hook:
                faults += 1
                attached[k] = hit
                pageback += sum(ntok(steps[j][1]) for j in hit)
                if wasted:
                    cost += sum(ntok(r + ":" + x) for r, x in window) * READ
                hit = []
            if hit:
                faults += 1
                for j in hit:  # page back: the layer restores the observation for this and later calls
                    restored.add(j)
                    pageback += ntok(steps[j][1])
                window = list(sys_and_issue)
                for j in range(k):
                    ai, obs = steps[j]
                    window.append(("ai", ai))
                    if j < masked_upto and j not in restored:
                        window.append(("user", stub(command(ai), obs, smart)))
                    elif cap and j not in restored:
                        window.append(("user", capped_q(obs, cap, ai) if qcap else capped(obs, cap)))
                    else:
                        window.append(("user", obs))
        if k == len(steps):
            break
        lens = [ntok(r + ":" + x) for r, x in window]
        total = sum(lens)
        if policy == "full_nocache":
            c = total
        else:
            # longest common prefix, in whole messages, with the previous request
            lcp = 0
            for a, b in zip(prev, window):
                if a != b:
                    break
                lcp += 1
            hit_t = sum(lens[:lcp])
            c = hit_t * READ + (total - hit_t) * WRITE
        cost += c
        sent += total
        calls += 1
        prev = window
    return cost, sent, calls, faults, pageback


POLICIES_ALL = [
    ("full_nocache", {}),
    ("full", {}),
    ("mask", {"keep": 5}),
    ("mask_batched", {"keep": 5, "batch": 10}),
    ("mask_batched", {"keep": 5, "batch": 10, "smart": True}),
    ("mask_batched", {"keep": 3, "batch": 15, "smart": True}),
    ("cap", {"cap": 400}),
    ("mask_batched", {"keep": 5, "batch": 10, "smart": True, "cap": 400}),
    ("mask_batched", {"keep": 5, "batch": 10, "smart": True, "cap": 200}),
]
POLICIES = [("full_nocache", {}), ("full", {}), ("cap", {"cap": 400}), ("cap", {"cap": 400, "qcap": True}),
            ("cap", {"cap": 250, "qcap": True}), ("mask_batched", {"keep": 5, "batch": 10, "smart": True, "cap": 400, "qcap": True})]
if os.environ.get("HOOKS") == "1":  # admission control through a host's tool-result hook
    POLICIES = [("full_nocache", {}), ("full", {}), ("cap", {"cap": 400}), ("cap", {"cap": 400, "hook": True}),
                ("cap", {"cap": 400, "hook": True, "wasted": True}), ("cap", {"cap": 800, "hook": True, "wasted": True})]
agg = {}
bucket = {}
for r in rows:
    nsteps = (len(r["trajectory"]) - 2) // 2
    b = "short(<20)" if nsteps < 20 else "mid(20-39)" if nsteps < 40 else "long(40+)"
    for name, kw in POLICIES:
        key = name + json.dumps(kw, sort_keys=True)
        c, s, calls, f, pb = simulate(r["trajectory"], name, **kw)
        a = agg.setdefault(key, [0, 0, 0, 0, 0])
        a[0] += c
        a[1] += s
        a[2] += calls
        a[3] += f
        a[4] += pb
        bb = bucket.setdefault(b, {}).setdefault(key, [0, 0])
        bb[0] += c
        bb[1] += s
base = agg["full_nocache{}"][0]
print(f"trajectories {len(rows)}, model calls {agg['full_nocache{}'][2]}")
print(f"{'policy':58} {'cost':>8} {'vs raw':>7} {'tok/call':>9} {'faults/call':>11}")
for key, (c, s, calls, f, pb) in agg.items():
    print(f"{key:58} {c / 1e6:8.1f} {base / c:6.1f}x {s / calls:9.0f} {f / calls:11.3f}")
for b, d in sorted(bucket.items()):
    raw = d["full_nocache{}"][0]
    print(b, "  ".join(f"{k.split('{')[0]}{'*' if 'cap' in k else ''}:{raw / v[0]:.1f}x" for k, v in d.items()))
