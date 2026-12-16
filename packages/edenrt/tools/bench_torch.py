"""PyTorch fp32 baseline on the same inputs as edenrt-bench (one JSON line per run).

Usage: python bench_torch.py link CKPT TEST_DUMP --threads N [--spec DIR]
       python bench_torch.py rec CKPT TEST_DUMP --threads N [--spec DIR] [--synthetic 100000]

link: every linker test pair (or, with --rankall, one request against every item of the first hidden world), scored
(a) in padded batches of 64 and (b) one pair at a time (no padding). rec: the first hidden test world's items encoded in batches of 128 (spec_recall.encode), its
requests encoded one at a time, MaxSim per request over all items as one padded fp32 einsum (padded tokens masked);
the synthetic store repeats that padded 1,507-item tensor (the full 100,000-item tensor would not fit in memory), so
it measures the same arithmetic per item.
"""

import argparse
import json
import os
import resource
import sys
import time

import torch

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from inputs import DEFAULT_SPEC, import_spec, link_pairs, rankall_pairs, rec_worlds  # noqa: E402


def best_of(fn, reps):
    best = float("inf")
    for _ in range(reps):
        t = time.perf_counter()
        fn()
        best = min(best, time.perf_counter() - t)
    return best


def rss_mb():
    return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("what", choices=["link", "rec"])
    ap.add_argument("ckpt")
    ap.add_argument("test")
    ap.add_argument("--threads", type=int, default=1)
    ap.add_argument("--spec", default=DEFAULT_SPEC)
    ap.add_argument("--reps", type=int, default=3)
    ap.add_argument("--synthetic", type=int, default=100_000)
    ap.add_argument("--rankall", action="store_true", help="link: one request against every item of a world")
    a = ap.parse_args()
    torch.set_num_threads(a.threads)
    L, R = import_spec(a.spec)
    out = {"torch": torch.__version__, "threads": a.threads}
    if a.what == "link":
        enc = rankall_pairs(L, a.test) if a.rankall else [p[0] for p in link_pairs(L, a.test)]
        out["inputs"] = "rankall" if a.rankall else "test pairs"
        t = time.perf_counter()
        net = L.Linker()
        net.load_state_dict(torch.load(a.ckpt, map_location="cpu"))
        net.eval()
        out["load_ms"] = (time.perf_counter() - t) * 1e3
        with torch.inference_mode():
            def batched():
                for i in range(0, len(enc), 64):
                    net(*L.batchify(enc[i:i + 64]))

            def single():
                for e in enc:
                    net(*L.batchify([e]))
            batched()
            out["pairs"] = len(enc)
            out["ms_per_pair_batch64"] = best_of(batched, a.reps) * 1e3 / len(enc)
            out["ms_per_pair_single"] = best_of(single, a.reps) * 1e3 / len(enc)
    else:
        w = rec_worlds(R, L, a.test, 1)[0]
        t = time.perf_counter()
        net = R.Enc()
        net.load_state_dict(torch.load(a.ckpt, map_location="cpu"))
        net.eval()
        out["load_ms"] = (time.perf_counter() - t) * 1e3
        items, reqs = w["items"], w["reqs"]
        with torch.inference_mode():
            enc_items = lambda: R.encode(net, items, 1)
            enc_items()
            out["items"] = len(items)
            out["ms_per_item_encode"] = best_of(enc_items, a.reps) * 1e3 / len(items)
            out["ms_per_request_encode"] = best_of(lambda: [R.encode(net, [q], 0) for q in reqs], a.reps) * 1e3 / len(reqs)
            D = [d[:len(s)] for d, s in zip([x for b in R.encode(net, items, 1) for x in b], items)]
            T = max(len(d) for d in D)
            Dp = torch.zeros(len(D), T, D[0].shape[1])
            pad = torch.ones(len(D), T, dtype=torch.bool)
            for i, d in enumerate(D):
                Dp[i, :len(d)] = d
                pad[i, :len(d)] = False
            Q = [R.encode(net, [q], 0)[0][0] for q in reqs]

            def ms(q):
                return torch.einsum("qd,ntd->nqt", q, Dp).masked_fill(pad[:, None, :], float("-inf")).max(-1).values.sum(-1)
            out["ms_maxsim_real_items"] = best_of(lambda: [ms(q) for q in Q], a.reps) * 1e3 / len(Q)
            rounds = -(-a.synthetic // len(D))
            nq = min(8, len(Q))
            t = best_of(lambda: [[ms(q) for _ in range(rounds)] for q in Q[:nq]], 1)
            out["synthetic_items"] = rounds * len(D)
            out["ms_maxsim_synthetic"] = t * 1e3 / nq
    out["peak_rss_mb"] = rss_mb()
    print(json.dumps(out))


if __name__ == "__main__":
    main()
