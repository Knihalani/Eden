"""Sweep the selection threshold for a trained CBA checkpoint on one or more JSONL evaluation files."""
import argparse
import json
import os
import sys

import torch

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import train as T  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("model")
    ap.add_argument("files", nargs="+")
    ap.add_argument("--limit", type=int, default=400)
    ap.add_argument("--jobs", type=int, default=8)
    args = ap.parse_args()
    ck = torch.load(args.model, map_location="cpu", weights_only=False)
    a = argparse.Namespace(**ck["args"])
    m = T.CBA(a.bits, a.dim, a.hidden, attention=getattr(a, "attention", False))
    m.load_state_dict(ck["model"])
    m.eval()
    dev = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    m = m.to(dev)
    for path in args.files:
        rows = T.prepare_file(path, os.path.basename(path).split(".")[0], args.limit, a.bits, a.cap, args.jobs)
        print(path)
        for thr in [-8.0, -6.0, -4.0, -2.0, -1.0, -0.5, 0.0, 0.5, 1.0, 1.5, 2.0, 3.0]:
            met = T.evaluate(m, rows, dev, 8, thr=thr)
            keep = {k: met[k] for k in ["linePrecision", "lineRecall", "rowHit", "hardRowRate", "nullCorrect", "byteRatio", "selectedLines"]}
            print(thr, json.dumps(keep, sort_keys=True), flush=True)


if __name__ == "__main__":
    main()
