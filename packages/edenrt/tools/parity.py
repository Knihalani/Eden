"""Parity of the edenrt runtime against PyTorch fp32 on real pairs and items from a test dump.

Usage: python parity.py --link LINK.pt LINK.edrt --rec REC.pt REC.edrt --test TEST_DUMP.jsonl
       [--spec DIR] [--lib libedenrt.so] [--isa all|NAME] [--worlds N] [--json OUT.json]

Linker: every test pair spec_link.main scores (planted, decoy, cross, random): Pearson of logits, max |logit diff|,
max |probability diff|, and AUROC planted vs decoy / cross / random computed from torch's and from the runtime's
scores. Recall: every item and request of the hidden test worlds: cosine of the runtime's float token vectors to
torch's, MaxSim scores (runtime: int8 store, int8 request) against torch's fp32 MaxSim: Pearson, max |diff|, and
the planted item's rank (top-10 / top-50 rates both ways).
"""

import argparse
import json
import os
import sys
import time

import numpy as np
import torch

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from edenrt import DEFAULT_LIB, Runtime  # noqa: E402
from inputs import DEFAULT_SPEC, import_spec, link_pairs, rec_worlds  # noqa: E402

ISAS = ["scalar", "sse4.1", "avx2", "avx-vnni", "avx512-vnni", "neon", "neon-dotprod"]


def pearson(a, b):
    return float(np.corrcoef(np.asarray(a, np.float64), np.asarray(b, np.float64))[0, 1])


def isas(lib, model, which):
    if which != "all":
        return [which]
    ok = []
    for i in ISAS:
        try:
            Runtime(lib, model, i)
            ok.append(i)
        except RuntimeError:
            pass
    return ok


def link_parity(L, ckpt, model_path, test, lib, which):
    pairs = link_pairs(L, test)
    torch.set_num_threads(4)
    net = L.Linker()
    net.load_state_dict(torch.load(ckpt, map_location="cpu"))
    net.eval()
    enc = [p[0] for p in pairs]
    with torch.no_grad():
        ref = np.concatenate([net(*L.batchify(enc[i:i + 64])).numpy() for i in range(0, len(enc), 64)])
    kinds = np.array([p[1] for p in pairs])
    sig = lambda x: 1 / (1 + np.exp(-x))

    def aurocs(s):
        p = sig(s)
        return {k: L.auroc(p[kinds == "planted"], p[kinds == k]) for k in ("decoy", "cross", "random")}

    res = {"pairs": len(pairs), "mean_tokens": float(np.mean([len(e[1]) for e in enc])), "torch_auroc": aurocs(ref)}
    for isa in isas(lib, model_path, which):
        rt = Runtime(lib, model_path, isa)
        t0 = time.time()
        got = rt.link_logits(enc, threads=4)
        a = aurocs(got)
        res[isa] = {
            "pearson_logits": pearson(ref, got),
            "max_abs_diff_logit": float(np.abs(ref - got).max()),
            "mean_abs_diff_logit": float(np.abs(ref - got).mean()),
            "max_abs_diff_prob": float(np.abs(sig(ref) - sig(got)).max()),
            "auroc": a,
            "max_auroc_diff": max(abs(a[k] - res["torch_auroc"][k]) for k in a),
            "seconds": time.time() - t0,
        }
        got1 = rt.link_logits(enc[:64], threads=1)
        res[isa]["threads_1_vs_4_max_diff"] = float(np.abs(got1 - got[:64]).max())
    return res


def rec_parity(R, L, ckpt, model_path, test, lib, which, max_worlds):
    worlds = rec_worlds(R, L, test, max_worlds)
    torch.set_num_threads(4)
    net = R.Enc()
    net.load_state_dict(torch.load(ckpt, map_location="cpu"))
    net.eval()
    ref = []
    with torch.no_grad():
        for w in worlds:
            D = [d[:len(s)] for d, s in zip([x for b in R.encode(net, w["items"], 1) for x in b], w["items"])]
            Q = [R.encode(net, [q], 0)[0][0] for q in w["reqs"]]
            # Exact MaxSim over each item's own tokens: pad to one tensor, padded tokens never win the max.
            T = max(len(d) for d in D)
            Dp = torch.zeros(len(D), T, D[0].shape[1])
            pad = torch.ones(len(D), T, dtype=torch.bool)
            for i, d in enumerate(D):
                Dp[i, :len(d)] = d
                pad[i, :len(d)] = False
            S = []
            for q in Q:
                sim = torch.einsum("qd,ntd->nqt", q, Dp).masked_fill(pad[:, None, :], float("-inf"))
                S.append(sim.max(-1).values.sum(-1).numpy())
            ref.append((D, Q, S))
    res = {"worlds": len(worlds), "items": sum(len(w["items"]) for w in worlds),
           "requests": sum(len(w["reqs"]) for w in worlds),
           "mean_item_tokens": float(np.mean([len(s) for w in worlds for s in w["items"]]))}

    def ranks(S, planted):
        return np.array([int((s > s[p]).sum()) + 1 for s, p in zip(S, planted)])

    rk_ref = np.concatenate([ranks(r[2], w["planted"]) for w, r in zip(worlds, ref)])
    res["torch_rank"] = {"top10": float(np.mean(rk_ref <= 10)), "top50": float(np.mean(rk_ref <= 50)),
                         "median": float(np.median(rk_ref))}
    for isa in isas(lib, model_path, which):
        rt = Runtime(lib, model_path, isa)
        cos, s_ref, s_got, rk = [], [], [], []
        for w, (D, Q, S) in zip(worlds, ref):
            vf = rt.rec_encode(w["items"], 1, threads=4)
            for a, b in zip(vf, D):
                cos.append((a * b.numpy()).sum(-1))
            store = rt.rec_encode_items(w["items"], threads=4)
            qv = rt.rec_encode(w["reqs"], 0, threads=4)
            got = [rt.maxsim_all(q, store, threads=4) for q in qv]
            for q, qt in zip(qv, Q):
                cos.append((q * qt.numpy()).sum(-1))
            s_ref.append(np.concatenate(S))
            s_got.append(np.concatenate(got))
            rk.append(ranks(got, w["planted"]))
        cos = np.concatenate(cos)
        sr, sg, rk = np.concatenate(s_ref), np.concatenate(s_got), np.concatenate(rk)
        res[isa] = {
            "token_cosine_min": float(cos.min()), "token_cosine_mean": float(cos.mean()),
            "maxsim_pearson": pearson(sr, sg), "maxsim_max_abs_diff": float(np.abs(sr - sg).max()),
            "maxsim_mean_abs_diff": float(np.abs(sr - sg).mean()),
            "rank": {"top10": float(np.mean(rk <= 10)), "top50": float(np.mean(rk <= 50)),
                     "median": float(np.median(rk))},
            "planted_rank_equal": float(np.mean(rk == rk_ref)),
            "planted_rank_abs_diff_mean": float(np.mean(np.abs(rk - rk_ref))),
            "planted_rank_abs_diff_max": int(np.max(np.abs(rk - rk_ref))),
            "planted_rank_abs_diff_max_in_top50": int(np.max(np.abs(rk - rk_ref)[rk_ref <= 50], initial=0)),
        }
    return res


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--link", nargs=2, metavar=("CKPT", "EDRT"))
    ap.add_argument("--rec", nargs=2, metavar=("CKPT", "EDRT"))
    ap.add_argument("--test", required=True)
    ap.add_argument("--spec", default=DEFAULT_SPEC)
    ap.add_argument("--lib", default=DEFAULT_LIB)
    ap.add_argument("--isa", default="all")
    ap.add_argument("--worlds", type=int, default=None)
    ap.add_argument("--json")
    a = ap.parse_args()
    L, R = import_spec(a.spec)
    out = {}
    if a.link:
        out["linker"] = link_parity(L, a.link[0], a.link[1], a.test, a.lib, a.isa)
        print(json.dumps({"linker": out["linker"]}, indent=1), flush=True)
    if a.rec:
        out["recall"] = rec_parity(R, L, a.rec[0], a.rec[1], a.test, a.lib, a.isa, a.worlds)
        print(json.dumps({"recall": out["recall"]}, indent=1), flush=True)
    if a.json:
        json.dump(out, open(a.json, "w"), indent=1)


if __name__ == "__main__":
    main()
