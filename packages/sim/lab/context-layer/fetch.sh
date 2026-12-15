#!/usr/bin/env bash
# Downloads the public data and the small model the context-layer proofs of concept read, into $EDEN_POC_DATA
# (default ./poc-data). Licences: LongMemEval MIT, SWE-agent trajectories CC-BY-4.0, MemoryAgentBench MIT,
# Qwen2.5-1.5B-Instruct GGUF Apache-2.0. The hidden-context dump comes from Eden's own simulator (see README.md).
set -euo pipefail
R="${EDEN_POC_DATA:-poc-data}"
HF=https://huggingface.co
mkdir -p "$R/data/lme" "$R/data/swe" "$R/data/mab" "$R/models"
curl -fsSL -o "$R/data/lme/longmemeval_s_cleaned.json" "$HF/datasets/xiaowu0162/longmemeval-cleaned/resolve/main/longmemeval_s_cleaned.json"
curl -fsSL -o "$R/data/lme/longmemeval_oracle.json" "$HF/datasets/xiaowu0162/longmemeval-cleaned/resolve/main/longmemeval_oracle.json"
curl -fsSL -o "$R/data/swe/train0.parquet" "$HF/datasets/nebius/SWE-agent-trajectories/resolve/main/data/train-00000-of-00012.parquet"
curl -fsSL -o "$R/data/mab/cr.parquet" "$HF/datasets/ai-hyz/MemoryAgentBench/resolve/main/data/Conflict_Resolution-00000-of-00001.parquet"
curl -fsSL -o "$R/models/qwen2.5-1.5b-instruct-q4_k_m.gguf" "$HF/Qwen/Qwen2.5-1.5B-Instruct-GGUF/resolve/main/qwen2.5-1.5b-instruct-q4_k_m.gguf"
echo "done: $R"
