"""Writes benchmark token files from a test dump: OUT/link-pairs.bin (every linker test pair), OUT/rec-items.bin and
OUT/rec-reqs.bin (the items and requests of the first hidden test world).

Usage: python make_inputs.py TEST_DUMP.jsonl OUT_DIR [--spec DIR]
"""

import argparse
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from edenrt import write_link_tokens, write_rec_tokens  # noqa: E402
from inputs import DEFAULT_SPEC, import_spec, link_pairs, rec_worlds  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("test")
    ap.add_argument("out")
    ap.add_argument("--spec", default=DEFAULT_SPEC)
    a = ap.parse_args()
    L, R = import_spec(a.spec)
    os.makedirs(a.out, exist_ok=True)
    pairs = link_pairs(L, a.test)
    write_link_tokens(os.path.join(a.out, "link-pairs.bin"), [p[0] for p in pairs])
    w = rec_worlds(R, L, a.test, 1)[0]
    write_rec_tokens(os.path.join(a.out, "rec-items.bin"), w["items"])
    write_rec_tokens(os.path.join(a.out, "rec-reqs.bin"), w["reqs"])
    print(f"{len(pairs)} pairs, {len(w['items'])} items, {len(w['reqs'])} requests -> {a.out}")


if __name__ == "__main__":
    main()
