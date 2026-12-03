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
        inp = out = proxyout = posden = poshit = usefulhit = seltok = strictuseful = hardtok = nullout = exact = spanden = spanhit = 0
        for row in rs:
            lines = row["output"].split("\n")
            sel = set(row["selected"])
            pos = set(row["positive"])
            use = set() if row["none"] else pos | set(row["support"])
            hard = set(row["hard_negative"])
            lt = [len(enc.encode(x)) for x in lines]
            inp += len(enc.encode(row["output"]))
            out += len(enc.encode(row["text"]))
            if row["text"] or not row.get("confidentNull"):
                proxyout += len(enc.encode(row["output"]))
            else:
                proxyout += len(enc.encode("[toolfilter: no relevant lines found]"))
            st = sum(lt[i] for i in sel if i < len(lt))
            posden += sum(lt[i] for i in pos if i < len(lt))
            poshit += sum(lt[i] for i in pos & sel if i < len(lt))
            seltok += st
            # Span refinement emits only part of a selected physical line, so source-line tokens cannot be reused as
            # output-token precision. The renderer preserves one output line per selected source line in source order;
            # classify each rendered segment by its source label instead.
            rendered = row["text"].split("\n") if row["text"] else []
            ordered = sorted(sel)
            for k, segment in enumerate(rendered):
                n = len(enc.encode(segment))
                source = ordered[k] if k < len(ordered) else -1
                if source in use:
                    usefulhit += n
                if source in pos:
                    strictuseful += n
                if source in hard:
                    hardtok += n
            if row["none"]:
                nullout += len(enc.encode(row["text"]))
            for spans in (row.get("required_spans") or {}).values():
                for span in spans:
                    n = len(enc.encode(span))
                    spanden += n
                    if span in row["text"]:
                        spanhit += n
            if (pos and pos <= sel and not (sel - use)) or (row["none"] and not sel):
                exact += 1
        print(json.dumps({
            "suite": name,
            "rows": len(rs),
            "inputTokens": inp,
            "outputTokens": out,
            "tokenRatio": out / max(1, inp),
            "tokenReduction": inp / max(1, out),
            "proxyOutputTokens": proxyout,
            "proxyTokenRatio": proxyout / max(1, inp),
            "proxyTokenReduction": inp / max(1, proxyout),
            "positiveTokenRecall": poshit / max(1, posden),
            "decisiveSpanTokenRecall": (spanhit / spanden) if spanden else None,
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
