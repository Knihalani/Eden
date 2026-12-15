"""PoC M, offline: sweep the cross-encoder gate TAU over hook_replay.py's recorded rankings.

The agent's call was generated once, with the packet at the run's TAU; changing TAU here changes delivery and
interruptions but not what the agent would have written, so read the sweep as the gate's trade-off, not the agent's.

Per TAU and arm, on hidden tasks: planted fact delivered at pre_llm_call, at pre_tool_call, either. On control tasks
(nothing should change the action): turns that got any packet, acting calls that got blocked.

Usage: python hook_replay_sweep.py hook_replay.json
"""

import json
import sys

import numpy as np

rows = json.load(open(sys.argv[1]))


def packet(top, tau, k=3, budget=450, skip_in_pk=False):
    out, used = [], 0
    for e in top:
        s, tgt, nt = e[0], e[1], e[2]
        if s < tau or (skip_in_pk and len(e) > 3 and e[3]):
            continue
        if len(out) == k or used + nt > budget:
            break
        out.append(tgt)
        used += nt
    return out


print(f"{len(rows)} task runs")
print(f"{'TAU':>5} {'arm':>3} | {'hidden: pre_llm':>15} {'pre_tool':>8} {'either':>7} | {'control: packet':>15} {'blocked':>8}")
for tau in (-2, -1, 0, 1, 2, 3, 4, 5, 6):
    for arm in ("R", "RD"):
        H = [r["arms"][arm] for r in rows if r["variant"] == "hidden"]
        C = [r["arms"][arm] for r in rows if r["variant"] == "control"]
        pl = [1 in packet(a["pre_llm_top"], tau) for a in H]
        pt = [a["acting"] and 1 in packet(a["pre_tool_top"], tau, skip_in_pk=True) for a in H]
        either = [x or y for x, y in zip(pl, pt)]
        cp = [len(packet(a["pre_llm_top"], tau)) > 0 for a in C]
        cb = [a["acting"] and len(packet(a["pre_tool_top"], tau, skip_in_pk=True)) > 0 for a in C]
        print(f"{tau:5} {arm:>3} | {np.mean(pl) * 100:14.1f}% {np.mean(pt) * 100:7.1f}% {np.mean(either) * 100:6.1f}% |"
              f" {np.mean(cp) * 100:14.1f}% {np.mean(cb) * 100:7.1f}%")
for arm in ("R", "RD"):
    A = [r["arms"][arm] for r in rows]
    print(f"{arm}: acting call {np.mean([a['acting'] for a in A]) * 100:.0f}%; pre_llm wait median "
          f"{np.median([a['pre_llm_s'] for a in A]):.2f}s p90 {np.percentile([a['pre_llm_s'] for a in A], 90):.2f}s; "
          f"pre_tool median {np.median([a['pre_tool_s'] for a in A if a['acting']]):.2f}s")
print(f"sidecar draft alone: median {np.median([r['draft_s'] for r in rows]):.2f}s, p90 {np.percentile([r['draft_s'] for r in rows], 90):.2f}s")
