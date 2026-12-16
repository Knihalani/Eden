"""Centroids for the recall encoder's compressed store: k-means over item token vectors of training worlds.

Usage: python -I fit_codebook.py SPEC_DIR RECALL.pt TRAIN_DUMP.jsonl OUT.npy [K=4096] [N_ITEMS=6000]
Env: TIME as for spec_recall.py (must match the checkpoint). Fit on training worlds only, never on test worlds;
a deployment may refit on the user's own items.
"""
import random
import sys

import numpy as np
import torch


def kmeans(X, k, iters=12, seed=0):
    g = torch.Generator().manual_seed(seed)
    C = X[torch.randperm(len(X), generator=g)[:k]].clone()
    for _ in range(iters):
        a = torch.cat([(X[i:i + 8192] @ C.T).argmax(1) for i in range(0, len(X), 8192)])
        S = torch.zeros_like(C).index_add_(0, a, X)
        empty = torch.bincount(a, minlength=k) == 0
        S[empty] = X[torch.randint(len(X), (int(empty.sum()),), generator=g)]  # reseed empty clusters
        C = torch.nn.functional.normalize(S, dim=-1)
    return C


def main():
    spec, ckpt, train, out = sys.argv[1:5]
    k = int(sys.argv[5]) if len(sys.argv) > 5 else 4096
    n_items = int(sys.argv[6]) if len(sys.argv) > 6 else 6000
    sys.path.insert(0, spec)
    import spec_link as L
    import spec_recall as R
    m = R.Enc()
    m.load_state_dict(torch.load(ckpt, map_location="cpu"))
    m.eval()
    worlds = [w for w in L.load(train, lambda s: s not in L.TEST_SUITES) if w["variant"] == "hidden"]
    items = [(it, w["now"]) for w in worlds for it in w["items"]]
    random.seed(0)
    items = random.sample(items, min(n_items, len(items)))
    with torch.no_grad():
        seqs = [R.tokenize(R.item_text(it, now), now, False) for it, now in items]
        X = torch.cat([b[i][b[i].abs().sum(-1) > 0] for b in R.encode(m, seqs, 1) for i in range(len(b))])
    print(f"{len(X)} tokens from {len(items)} items; k={k}", file=sys.stderr)
    np.save(out, kmeans(X, k).numpy().astype(np.float32))


if __name__ == "__main__":
    main()
