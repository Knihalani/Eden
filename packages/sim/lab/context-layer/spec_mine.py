"""Hard negatives for the linker, mined by the recall encoder from the training worlds.

The linker only ever reads the recall encoder's candidates, so the wrong items it must reject are the ones the
encoder ranks high. Training it on exactly those matches the distribution it meets at inference; the decoys,
cross-task facts and random items it is otherwise trained on are a different, easier mix.

Usage: python spec_mine.py RECALL.pt TRAIN_DUMP.jsonl OUT.json [K=10]
Env: TIME (must match the recall checkpoint), DEVICE. Training worlds only (never the test suites). OUT maps
"suite|seed|template" to the K best-scored items that are not the planted fact, best first; spec_link.py reads
it with MINED=OUT.json.
"""
import json
import os
import sys
import time

import numpy as np
import torch

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import spec_link as L  # noqa: E402
import spec_recall as R  # noqa: E402


def main():
    ckpt, train, out = sys.argv[1:4]
    k = int(sys.argv[4]) if len(sys.argv) > 4 else 10
    m = R.Enc().to(R.DEVICE)
    m.load_state_dict(torch.load(ckpt, map_location=R.DEVICE))
    m.eval()
    worlds = [w for w in L.load(train, lambda s: s not in L.TEST_SUITES) if w["variant"] == "hidden"]
    mined, ranks, t0 = {}, [], time.time()
    with torch.no_grad():
        for wi, w in enumerate(worlds):
            seqs = [R.tokenize(R.item_text(it, w["now"]), w["now"], False) for it in w["items"]]
            D = R.encode(m, seqs, 1)
            idx = {it["id"]: i for i, it in enumerate(w["items"])}
            for t in w["tasks"]:
                if t["planted"] not in idx:
                    continue
                q = R.encode(m, [R.tokenize(t["request"], w["now"], True)], 0)[0][0]
                s = torch.cat([R.maxsim(q, d) for d in D]).cpu().numpy()
                f = idx[t["planted"]]
                ranks.append(int((s > s[f]).sum()) + 1)
                order = [int(i) for i in np.argsort(-s) if i != f][:k]
                mined[f"{w['suite']}|{w['seed']}|{t['template']}"] = [w["items"][i]["id"] for i in order]
            if wi % 20 == 0:
                print(f"world {wi}/{len(worlds)} {time.time() - t0:.0f}s", flush=True)
    r = np.array(ranks)
    print(f"{len(mined)} requests; planted fact's rank on training worlds: top10 {np.mean(r <= 10):.2f}, "
          f"top50 {np.mean(r <= 50):.2f}, median {np.median(r):.0f}", flush=True)
    json.dump(mined, open(out, "w"))


if __name__ == "__main__":
    main()
