"""PoC L: when is prefetching the agent's next read worth it, priced per integration surface?

PoC F showed the next file an agent opens is usually already named in its window, and a heuristic names it first
25% of the time. Prefetching means Eden appends the predicted file (capped at 400 tokens, PoC C's admission cap) to
the current tool result, so the agent skips one step. A hit saves that model call: its cached prefix read (0.1x) and
its output (5x input price), plus a round trip of latency. A miss adds the extract to the window:
  host hooks (transform_tool_result, PostToolUse): the host keeps it, so it is written once (1.25x) and re-read
                                                   (0.1x) on every later call;
  proxy / framework hook: Eden placed it in the volatile tail and drops it on the next call: paid once (1x).
So the break-even confidence differs by surface. The predictor's top-1 is binned by a confidence cue
(what the last step was, how many paths the last observation named) and each bin is priced.

Usage: python prefetch_value.py N_TRAJ
"""

import os
import re
import sys
from collections import defaultdict

import pyarrow.parquet as pq

ROOT = os.environ.get("EDEN_POC_DATA", "poc-data")
N = int(sys.argv[1]) if len(sys.argv) > 1 else 2000
rows = pq.read_table(ROOT + "/data/swe/train0.parquet", columns=["trajectory"]).slice(0, N).to_pylist()
READ_PRICE, WRITE_PRICE, OUT_PRICE, CAP = 0.1, 1.25, 5.0, 400
PATH = re.compile(r"(?<![\w/])((?:[\w.-]+/)*[\w.-]+\.(?:py|js|ts|rs|go|java|c|h|cpp|rb|md|txt|cfg|toml|yaml|yml|json|ini|rst))\b")


def tok(s):
    return len(s or "") // 4


def command(ai_text):
    m = re.findall(r"```\n?(.*?)\n?```", ai_text or "", re.S)
    return m[-1].strip() if m else ""


def base(p):
    return p.rstrip("/").split("/")[-1]


bins = defaultdict(lambda: {"n": 0, "hit": 0, "save": 0.0, "miss_hook": 0.0, "miss_proxy": 0.0})
total_cost = 0.0
total_calls = 0
for r in rows:
    tr = r["trajectory"]
    issue = tr[1]["text"] or ""
    calls = [i for i in range(2, len(tr) - 1, 2) if tr[i]["role"] == "ai"]
    total_calls += len(calls)
    prefix = tok(tr[0]["text"]) + tok(issue)
    new = prefix
    for n_call, i in enumerate(calls):
        out = tok(tr[i]["text"])
        total_cost += prefix * READ_PRICE + new * WRITE_PRICE + out * OUT_PRICE  # earlier prefix read, new part written
        obs = tr[i + 1]["text"] or ""
        # predict the next open from this step's observation (made when the observation arrives, before the next call)
        if n_call + 1 < len(calls):
            nxt = command(tr[calls[n_call + 1]]["text"])
            parts = nxt.split()
            last_cmd = (command(tr[i]["text"]).split() or [""])[0]
            paths = []
            for p in reversed(PATH.findall(obs)):
                if base(p) not in paths:
                    paths.append(base(p))
            if paths:
                if last_cmd in ("find_file", "find") and len(paths) == 1:
                    cue = "find returned one file"
                elif "Traceback" in obs:
                    cue = "traceback (deepest frame)"
                elif len(paths) == 1:
                    cue = "one path in the result"
                elif len(paths) <= 3:
                    cue = "2-3 paths"
                else:
                    cue = "4+ paths"
                b = bins[cue]
                b["n"] += 1
                opened = parts[0] in ("open", "cat") and len(parts) > 1
                nxt_out = tok(tr[calls[n_call + 1]]["text"])
                nxt_obs = tok(tr[calls[n_call + 1] + 1]["text"]) if calls[n_call + 1] + 1 < len(tr) else 0
                remaining = len(calls) - n_call - 2
                if opened and base(parts[1].strip("\"'")) == paths[0]:
                    b["hit"] += 1
                    # the skipped call: its prefix read and its output; the file's text arrives either way
                    b["save"] += (prefix + new) * READ_PRICE + nxt_out * OUT_PRICE
                else:
                    e = CAP
                    b["miss_hook"] += e * WRITE_PRICE + e * READ_PRICE * max(remaining, 0)
                    b["miss_proxy"] += e * 1.0
        prefix += new
        new = out + tok(obs)

print(f"{len(rows)} trajectories; prices: read {READ_PRICE}x, write {WRITE_PRICE}x, output {OUT_PRICE}x input; extract cap {CAP}")
print(f"{'cue':28} {'n':>6} {'hit':>6}  {'net/event hooks':>16} {'net/event proxy':>16}")
gain_hook = gain_proxy = gain_hook_gated = gain_proxy_gated = 0.0
for cue, b in sorted(bins.items(), key=lambda x: -x[1]["hit"] / max(x[1]["n"], 1)):
    nh = (b["save"] - b["miss_hook"]) / b["n"]
    npx = (b["save"] - b["miss_proxy"]) / b["n"]
    gain_hook += b["save"] - b["miss_hook"]
    gain_proxy += b["save"] - b["miss_proxy"]
    gain_hook_gated += max(0, b["save"] - b["miss_hook"])
    gain_proxy_gated += max(0, b["save"] - b["miss_proxy"])
    print(f"{cue:28} {b['n']:6} {b['hit'] / b['n'] * 100:5.1f}%  {nh:16.0f} {npx:16.0f}")
print(f"net saving vs the whole run's cost (prefetch on every cue / only cues that pay):")
print(f"  host hooks: {gain_hook / total_cost * 100:+.1f}% / {gain_hook_gated / total_cost * 100:+.1f}%")
print(f"  proxy:      {gain_proxy / total_cost * 100:+.1f}% / {gain_proxy_gated / total_cost * 100:+.1f}%")
hits = sum(b["hit"] for b in bins.values())
print(f"model calls skipped (prefetch on every cue): {hits} of {total_calls} "
      f"(each is one round trip of latency)")
