"""PoC F: how much of an agent's work is fetching context, and could a context layer have predicted the fetch?

On SWE-agent trajectories (nebius/SWE-agent-trajectories, CC-BY-4.0): classify each agent step by its command.
A 'read' step only brings something into the window (open, cat, search, find, ls, goto, scroll). For file opens:
is the file named in what the agent could already see (issue + previous observations), and would a simple
predictor (paths in the latest observation, most recent first, then the issue) have named it in its top 1 / 3?

Usage: python prefetch.py N_TRAJ
"""

import os

ROOT = os.environ.get("EDEN_POC_DATA", "poc-data")

import re
import sys
from collections import Counter

import pyarrow.parquet as pq

N = int(sys.argv[1]) if len(sys.argv) > 1 else 1000
t = pq.read_table(ROOT + "/data/swe/train0.parquet", columns=["trajectory", "target"])
rows = t.slice(0, N).to_pylist()

READ = {"open", "cat", "search_dir", "search_file", "find_file", "find", "grep", "ls", "goto", "scroll_down",
        "scroll_up", "head", "tail"}
PATH = re.compile(r"(?<![\w/])((?:[\w.-]+/)*[\w.-]+\.(?:py|js|ts|rs|go|java|c|h|cpp|rb|md|txt|cfg|toml|yaml|yml|json|ini|rst))\b")


def command(ai_text):
    m = re.findall(r"```\n?(.*?)\n?```", ai_text or "", re.S)
    return m[-1].strip() if m else ""


def base(p):
    return p.rstrip("/").split("/")[-1]


kinds = Counter()
top5 = 0
opens = seen_any = seen_last = top1 = top3 = 0
search_terms = search_seen = 0
steps_total = 0
consecutive_reads = []
for r in rows:
    tr = r["trajectory"]
    issue = tr[1]["text"] or ""
    obs_hist = []
    opened_list = []
    run = 0
    for i in range(2, len(tr) - 1, 2):
        if tr[i]["role"] != "ai":
            continue
        cmd = command(tr[i]["text"])
        word = cmd.split()[0] if cmd.split() else ""
        steps_total += 1
        kinds["read" if word in READ else "act" if word in ("edit", "create", "python", "submit", "pytest") else "other"] += 1
        if word in READ:
            run += 1
        else:
            if run:
                consecutive_reads.append(run)
            run = 0
        if word in ("open", "cat") and len(cmd.split()) > 1:
            target = base(cmd.split()[1].strip("\"'"))
            opens += 1
            visible = issue + "\n".join(obs_hist)
            if target in visible:
                seen_any += 1
            last = obs_hist[-1] if obs_hist else issue
            if target in last:
                seen_last += 1
            cands = []
            prev_ai = tr[i - 2]["text"] if i >= 4 else ""
            # the latest observation's paths, last mentioned first (a traceback's deepest frame is last), then
            # the agent's own previous message, then the issue; files already opened in this session go last
            opened = {base(x) for x in opened_list}
            for src, rev in ((last, True), (prev_ai, True), (issue, False)):
                ps = PATH.findall(src)
                for p in (reversed(ps) if rev else ps):
                    b = base(p)
                    if b not in cands:
                        cands.append(b)
            cands = [c for c in cands if c not in opened] + [c for c in cands if c in opened]
            if cands[:1] == [target]:
                top1 += 1
            if target in cands[:3]:
                top3 += 1
            if target in cands[:5]:
                top5 += 1
            opened_list.append(target)
        if word in ("search_dir", "search_file", "grep") and len(cmd.split()) > 1:
            term = cmd.split()[1].strip("\"'")
            search_terms += 1
            if term in issue + "\n".join(obs_hist):
                search_seen += 1
        obs_hist.append(tr[i + 1]["text"] or "")
    if run:
        consecutive_reads.append(run)

print(f"trajectories {len(rows)}, agent steps {steps_total}")
for k, v in kinds.most_common():
    print(f"  {k:6} {v / steps_total * 100:5.1f}% of steps")
print(f"file opens {opens}: target already named in the visible window {seen_any / opens * 100:.1f}%, "
      f"in the latest observation {seen_last / opens * 100:.1f}%")
print(f"  predictor (latest observation's paths, then the issue's): top-1 {top1 / opens * 100:.1f}%, top-3 {top3 / opens * 100:.1f}%, top-5 {top5 / opens * 100:.1f}%")
print(f"search steps {search_terms}: term already in the visible window {search_seen / max(search_terms, 1) * 100:.1f}%")
cr = Counter(min(x, 5) for x in consecutive_reads)
print("runs of consecutive read steps (5 = 5+):", dict(sorted(cr.items())))
