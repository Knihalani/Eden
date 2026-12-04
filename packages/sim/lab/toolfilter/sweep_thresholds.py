"""Export temporary artifacts at several utility thresholds and evaluate them with the exact TypeScript runtime."""
import argparse
import json
import subprocess
import sys
from pathlib import Path


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("model")
    ap.add_argument("outdir")
    ap.add_argument("suites", nargs="+")
    ap.add_argument("--thresholds", default="-2,0,1,2,3,4")
    ap.add_argument("--spans", action="store_true")
    args = ap.parse_args()
    outdir = Path(args.outdir)
    outdir.mkdir(parents=True, exist_ok=True)
    rows = []
    for thr in [float(x) for x in args.thresholds.split(",") if x.strip()]:
        tag = str(thr).replace("-", "m").replace(".", "p")
        artifact = outdir / f"tf-{tag}.bin"
        parity = outdir / f"parity-{tag}.json"
        subprocess.run([
            sys.executable, "packages/sim/lab/toolfilter/export.py", args.model, str(artifact), str(parity), "--threshold", str(thr), *( ["--spans"] if args.spans else [] )
        ], check=True, stdout=subprocess.DEVNULL)
        cp = subprocess.run(
            ["bun", "packages/sim/lab/toolfilter/eval_ts.ts", str(artifact), *args.suites],
            check=True, text=True, capture_output=True,
        )
        suites = []
        for line in cp.stdout.strip().splitlines():
            file, raw = line.split(" ", 1)
            met = json.loads(raw)
            suites.append({"file": file, **{k: met[k] for k in ["lineRecall", "linePrecision", "rowHit", "hardRowRate", "nullCorrect", "exactRowRate", "byteRatio", "meanMs"]}})
        rows.append({"threshold": thr, "suites": suites})
    print(json.dumps(rows, indent=2))


if __name__ == "__main__":
    main()
