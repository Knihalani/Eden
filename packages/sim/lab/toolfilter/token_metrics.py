"""Token-level exactness measurements for `dump_selections.ts` output.

Requires `pip install tiktoken`. Uses OpenAI's o200k BPE as a stable proxy-token measurement; Anthropic token counts
differ slightly but the compression ratios are the operationally relevant comparison.
"""
import argparse
import json
import sys

import tiktoken


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("selections")
    args = ap.parse_args()
    enc = tiktoken.get_encoding("o200k_base")
    rows = [json.loads(x) for x in open(args.selections)]
    suites = {}
    for row in rows:
        suites.setdefault(row.get("source", "rows"), []).append(row)
    for name, rs in suites.items():
        inp = out = posden = poshit = usefulhit = seltok = strictuseful = hardtok = nullout = exact = 0
        for row in rs:
            lines = row["output"].split("\n")
            sel = set(row["selected"])
            pos = set(row["positive"])
            use = set() if row["none"] else pos | set(row["support"])
            hard = set(row["hard_negative"])
            lt = [len(enc.encode(x)) for x in lines]
            inp += len(enc.encode(row["output"]))
            out += len(enc.encode(row["text"]))
            st = sum(lt[i] for i in sel if i < len(lt))
            posden += sum(lt[i] for i in pos if i < len(lt))
            poshit += sum(lt[i] for i in pos & sel if i < len(lt))
            seltok += st
            usefulhit += sum(lt[i] for i in sel & use if i < len(lt))
            # Separators are rendered only between selected lines. Counting them in the exact rendered-output
            # denominator but not in useful numerator keeps newline overhead out of useful precision.
            strictuseful += sum(lt[i] for i in sel & pos if i < len(lt))
            hardtok += sum(lt[i] for i in sel & hard if i < len(lt))
            if row["none"]:
                nullout += len(enc.encode(row["text"]))
            if (pos and pos <= sel and not (sel - use)) or (row["none"] and not sel):
                exact += 1
        print(json.dumps({
            "suite": name,
            "rows": len(rs),
            "inputTokens": inp,
            "outputTokens": out,
            "tokenRatio": out / max(1, inp),
            "tokenReduction": inp / max(1, out),
            "positiveTokenRecall": poshit / max(1, posden),
            "usefulTokenPrecision": usefulhit / max(1, out),
            "strictPositiveTokenPrecision": strictuseful / max(1, out),
            "uselessOutputTokens": max(0, out - usefulhit),
            "hardOutputTokens": hardtok,
            "nullOutputTokens": nullout,
            "exactRows": exact,
            "exactRowRate": exact / max(1, len(rs)),
        }, sort_keys=True))


if __name__ == "__main__":
    sys.exit(main())
