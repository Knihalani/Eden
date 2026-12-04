"""Fine-grained natural-evidence rows: teach the selector that one decisive sentence, not surrounding small talk, is useful."""
import argparse
import json
import random
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import gen_natural as G  # noqa: E402


def build_row(r, ident, split, pair=False):
    facts = [G.fact(r)]
    if pair:
        base = facts[0]
        a, b = sorted((G.clockv(r), G.clockv(r)))
        facts = [
            {"kind": "time", "topic": base["topic"], "org": base["org"], "value": f"{a}–{b}", "question": base["question"], "text": f"The {base['topic']} runs from {a} to {b}."},
            {"kind": "rate", "topic": base["topic"], "org": base["org"], "value": "a revised premium rate", "question": base["question"], "text": f"Shifts in the {base['topic']} are paid at a revised premium rate."},
        ]
    null = r.random() < .16 and not pair
    title = f"{facts[0]['topic'].title()} update"
    entries = [("support", f"- [{r.choice(G.SOURCES)}] {title}")]
    for _ in range(r.randint(3, 10)):
        entries.append(("noise", "  " + G.noise_sentence(r)))

    def insert_entry(kind, text):
        entries.insert(r.randint(1, len(entries)), (kind, "  " + text))

    if not null:
        for f in facts:
            pieces = [G.lead_in(r), f["text"], G.filler(r)] if r.random() < .5 else [f["text"], G.lead_in(r), G.filler(r)]
            at = r.randint(1, len(entries))
            for piece in pieces:
                entries.insert(at, ("positive" if piece == f["text"] else "noise", "  " + piece))
                at += 1
    if r.random() < .72:
        w = G.wrong_fact(r, facts[0])
        insert_entry("hard", w["text"])
    positive = [i for i, (kind, _line) in enumerate(entries) if kind == "positive"]
    support = [i for i, (kind, _line) in enumerate(entries) if kind == "support"]
    hard = [i for i, (kind, _line) in enumerate(entries) if kind == "hard"]
    intent = facts[0]["question"] if not pair else r.choice([
        f"Should I act on the {facts[0]['topic']}, and will time or pay change?",
        f"Check the {facts[0]['topic']}: what are the hours and does the rate change?",
    ])
    return {
        "id": f"{split}-span-{ident}", "split": split, "family": "natural-span", "tool": r.choice(["mcp__sources__search_gmail", "mcp__sources__search_drive", "mcp__eden__ask_context"]),
        "intent": intent, "args": json.dumps({"query": intent}), "output": "\n".join(line for _kind, line in entries),
        "positive": positive, "support": support, "hard_negative": hard, "none": null,
    }


def main():
    ap = argparse.ArgumentParser(); ap.add_argument("--out", required=True); ap.add_argument("--count", type=int, default=4000); ap.add_argument("--seed", type=int, default=77); ap.add_argument("--split", default="train")
    a = ap.parse_args(); r = random.Random(a.seed)
    with open(a.out, "w") as f:
        for i in range(a.count):
            f.write(json.dumps(build_row(r, i, a.split, pair=r.random() < .2)) + "\n")


if __name__ == "__main__":
    main()
