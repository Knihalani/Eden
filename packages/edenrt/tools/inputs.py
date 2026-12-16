"""Real inputs from a test dump, tokenised by the models' own code (spec_link.encode, spec_recall.tokenize).

The spec modules are imported from --spec (default: packages/sim/lab/context-layer)."""

import inspect
import os
import random
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_SPEC = os.path.normpath(os.path.join(HERE, "..", "..", "sim", "lab", "context-layer"))


def import_spec(spec_dir):
    sys.path.insert(0, spec_dir)
    import spec_link as L  # noqa: E402
    import spec_recall as R  # noqa: E402
    return L, R


def link_pairs(L, test_path):
    """spec_link.main's test pairs: (encoded, kind, suite) with kind planted / decoy / cross / random."""
    test_w = L.load(test_path, lambda s: s in L.TEST_SUITES)
    random.seed(5)
    te = L.examples(test_w, n_random=2)
    return [(L.encode(e[0], e[4], e[1], e[7]), e[6], e[3]) for e in te]


def rec_worlds(R, L, test_path, max_worlds=None):
    """Per hidden test world: item token sequences, request token sequences, the planted item index per request."""
    worlds = [w for w in L.load(test_path, lambda s: s in L.TEST_SUITES) if w["variant"] == "hidden"]
    takes_now = len(inspect.signature(R.item_text).parameters) > 1
    out = []
    for w in worlds[:max_worlds]:
        text = (lambda it: R.item_text(it, w["now"])) if takes_now else R.item_text
        items = [R.tokenize(text(it), w["now"], False) for it in w["items"]]
        idx = {it["id"]: i for i, it in enumerate(w["items"])}
        reqs, planted = [], []
        for t in w["tasks"]:
            if t["planted"] in idx:
                reqs.append(R.tokenize(t["request"], w["now"], True))
                planted.append(idx[t["planted"]])
        out.append({"suite": w["suite"], "items": items, "reqs": reqs, "planted": planted})
    return out


def rankall_pairs(L, test_path, n_tasks=1):
    """One request against every item of the first hidden test world (spec_link's RANKALL), for the first n tasks."""
    w = next(w for w in L.load(test_path, lambda s: s in L.TEST_SUITES) if w["variant"] == "hidden")
    dirx = L.directory(w["items"])
    return [L.encode(t["request"], it, w["now"], dirx) for t in w["tasks"][:n_tasks] for it in w["items"]]
