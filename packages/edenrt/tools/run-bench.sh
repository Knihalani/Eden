#!/usr/bin/env bash
# Every benchmark in README.md, one process at a time, one JSON line each, into OUT_DIR/bench.jsonl.
#
#   tools/run-bench.sh PYTHON LINK.pt LINK.edrt REC.pt REC.edrt TEST_DUMP.jsonl OUT_DIR [SPEC_DIR]
#
# PYTHON is an interpreter with torch and numpy. Run it on an otherwise idle machine.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
py=$1 link_pt=$2 link=$3 rec_pt=$4 rec=$5 test=$6 out=$7 spec=${8:-$here/../../sim/lab/context-layer}
bench=$here/../rust/target/release/edenrt-bench
wasm=$here/../rust/target/wasm32-unknown-unknown/release/edenrt.wasm
mkdir -p "$out"
log=$out/bench.jsonl
: >"$log"
"$py" -I "$here/make_inputs.py" "$test" "$out" --spec "$spec" 2>/dev/null
run() { echo "$*" >&2; "$@" 2>/dev/null | tail -1 | tee -a "$log"; }

isas=$("$py" -I -c "
import sys; sys.path.insert(0, '$here')
from edenrt import Runtime
for i in ['avx512-vnni', 'avx-vnni', 'avx2', 'sse4.1', 'neon-dotprod', 'neon']:
    try: Runtime('$here/../rust/target/release/libedenrt.so', '$link', i); print(i)
    except RuntimeError: pass
")
for isa in $isas; do
  for t in 1 4; do
    run "$bench" link "$link" "$out/link-pairs.bin" --isa "$isa" --threads "$t" --reps 5
    run "$bench" link "$link" "$out/link-rankall.bin" --isa "$isa" --threads "$t" --reps 3
    run "$bench" rec "$rec" "$out/rec-items.bin" "$out/rec-reqs.bin" --isa "$isa" --threads "$t" --reps 5 --synthetic 100000
  done
done
run "$bench" link "$link" "$out/link-pairs.bin" --isa scalar --threads 1 --reps 1 --limit 60
for t in 1 4; do
  run "$py" -I "$here/bench_torch.py" link "$link_pt" "$test" --threads "$t" --spec "$spec"
  run "$py" -I "$here/bench_torch.py" link "$link_pt" "$test" --threads "$t" --spec "$spec" --rankall --reps 1
  run "$py" -I "$here/bench_torch.py" rec "$rec_pt" "$test" --threads "$t" --spec "$spec" --synthetic 100000
done
if [ -f "$wasm" ]; then
  run bun "$here/wasm-bench.ts" "$wasm" "$link" "$out/link-pairs.bin" "$rec" "$out/rec-items.bin" "$out/rec-reqs.bin"
fi
echo "wrote $log" >&2
