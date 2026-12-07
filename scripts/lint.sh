#!/usr/bin/env bash
# The lint gate (CI step 2). eslint's errors always fail; its warnings fail past scripts/lint-warning-budget.txt.
# --quiet keeps warnings out of the output but --max-warnings still counts them, so one run is both gates at once:
# a new warning anywhere (complexity, depth, size) fails the check that used to ignore them all, and a cleanup
# that drops the count is locked in by lowering the budget file with it. `bun run lint` still prints every warning.
set -uo pipefail
cd "$(dirname "$0")/.."

budget=$(cat scripts/lint-warning-budget.txt) || exit 1
bun node_modules/eslint/bin/eslint.js packages scripts --quiet --max-warnings "$budget"
