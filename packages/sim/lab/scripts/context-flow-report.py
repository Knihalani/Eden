#!/usr/bin/env python3
"""Classify hidden-context misses from agent-ab.ts --context-flow JSONL.

Every row is content-free: ids, booleans and funnel stages only. The output is a
compact Markdown table plus one JSON line per classified task when --json is set.
"""
import argparse
import json
import sys
from collections import Counter, defaultdict
from pathlib import Path


def load(path):
    rows = []
    with open(path) as f:
        for line in f:
            line = line.strip()
            if line:
                rows.append(json.loads(line))
    return rows


def key(e):
    return (e.get("condition", ""), e.get("task", ""), e.get("runId", ""))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("flow", type=Path)
    ap.add_argument("--json", type=Path)
    args = ap.parse_args()
    events = load(args.flow)
    tasks = defaultdict(lambda: {"starts": [], "candidates": [], "pools": [], "injections": [], "asks": [], "ends": [], "grades": []})
    for e in events:
        t = e.get("type")
        if t == "task-start":
            tasks[key(e)]["starts"].append(e)
        elif t == "candidates":
            tasks[key(e)]["candidates"].append(e)
        elif t == "push-pool":
            tasks[key(e)]["pools"].append(e)
        elif t == "injection":
            tasks[key(e)]["injections"].append(e)
        elif t == "ask":
            tasks[key(e)]["asks"].append(e)
        elif t == "task-end":
            tasks[key(e)]["ends"].append(e)
        elif t == "graded":
            tasks[key(e)]["grades"].append(e)

    out = []
    counts = defaultdict(Counter)
    examples = defaultdict(lambda: defaultdict(list))
    for (condition, task, run), g in sorted(tasks.items()):
        start = g["starts"][-1] if g["starts"] else {}
        planted = start.get("planted") or (g["ends"][-1].get("planted") if g["ends"] else None)
        if not planted:
            stage = "no-planted-item"
        else:
            candidate_hit = any(planted in c.get("candidates", []) for c in g["candidates"])
            delivered_hit = any(planted in c.get("delivered", []) for c in g["candidates"])
            pool_hit = any(planted in p.get("pool", []) or planted in p.get("handed", []) for p in g["pools"])
            injected = any(i.get("hasPlanted") for i in g["injections"])
            first = any(i.get("hasPlanted") and i.get("step", 99) == 0 for i in g["injections"])
            asked = any(a.get("hasPlanted") for a in g["asks"])
            grade = g["grades"][-1] if g["grades"] else None
            kind = start.get("kind") or (grade or {}).get("kind") or (g["ends"][-1].get("kind") if g["ends"] else None) or "hidden"
            complete = bool(grade and grade.get("needed", 0) > 0 and grade.get("answered", 0) >= grade.get("needed", 0))
            false_concern = bool(grade and grade.get("answered", 0) > 0)
            if kind in ("control", "neutral"):
                seen_ask = any(a.get("hasPlanted") and a.get("seen", True) for a in g["asks"])
                if false_concern:
                    stage = "false-concern-used" if injected or seen_ask else "false-concern-unattributed"
                elif injected or seen_ask:
                    stage = "false-concern-delivered"
                elif grade is None:
                    stage = "control-ungraded"
                elif candidate_hit or pool_hit or delivered_hit or asked:
                    stage = "false-concern-candidate-only"
                elif not start.get("cached", False):
                    stage = "control-not-cached"
                else:
                    stage = "success-silent-control"
            elif not start.get("cached", False):
                stage = "not-cached"
            elif injected and first and complete:
                stage = "success-first-delivery-used"
            elif injected and first:
                stage = "delivered-first-not-enough"
            elif injected:
                stage = "delivered-late"
            elif delivered_hit:
                stage = "dump-delivered-no-injection"
            elif candidate_hit:
                stage = "candidate-not-delivered"
            elif pool_hit:
                stage = "pool-only-not-delivered"
            elif asked:
                stage = "ask-only"
            elif g["candidates"]:
                stage = "not-in-candidates"
            else:
                stage = "no-candidate-trace"
        row = {
            "condition": condition,
            "task": task,
            "runId": run,
            "planted": planted,
            "stage": stage,
            "cached": start.get("cached"),
            "synced": start.get("synced"),
            "candidateEvents": len(g["candidates"]),
            "poolEvents": len(g["pools"]),
            "injections": len(g["injections"]),
        }
        out.append(row)
        counts[condition][stage] += 1
        if len(examples[condition][stage]) < 8:
            examples[condition][stage].append(task)

    stages = sorted({s for c in counts.values() for s in c})
    print("| condition | tasks | " + " | ".join(stages) + " |")
    print("|---|--:|" + "--:|" * len(stages))
    for condition in sorted(counts):
        total = sum(counts[condition].values())
        print(f"| {condition} | {total} | " + " | ".join(str(counts[condition].get(s, 0)) for s in stages) + " |")
    print("\nExamples by stage:")
    for condition in sorted(examples):
        for stage in stages:
            xs = examples[condition].get(stage)
            if xs:
                print(f"- {condition} / {stage}: " + ", ".join(xs))
    if args.json:
        args.json.write_text("\n".join(json.dumps(r, sort_keys=True) for r in out) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
