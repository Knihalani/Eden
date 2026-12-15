"""PoC D: what injection costs on a local model when the context layer reuses the KV cache.

Qwen2.5-1.5B-Instruct Q4_K_M under llama.cpp on 4 CPU threads. A 2,000-token session prefix (real LongMemEval
chat turns). Measures time to first token for: the prefix cold; the same prefix with a 200-token injection appended
(prefix KV reused); stopping a generation after 16 tokens, appending the injection and resuming; restoring a saved
session state instead of recomputing it.
"""

import os

ROOT = os.environ.get("EDEN_POC_DATA", "poc-data")

import json
import time

from llama_cpp import Llama

llm = Llama(model_path=ROOT + "/models/qwen2.5-1.5b-instruct-q4_k_m.gguf",
            n_ctx=4096, n_threads=4, verbose=False)
d = json.load(open(ROOT + "/data/lme/longmemeval_oracle.json"))
hist = ""
for q in d[:40]:
    for s in q["haystack_sessions"]:
        for t in s:
            hist += f"{t['role']}: {t['content']}\n"
ids = llm.tokenize(hist.encode())[:2000]
prefix = "<|im_start|>system\nYou are a helpful assistant.<|im_end|>\n<|im_start|>user\n" + llm.detokenize(ids).decode(errors="ignore")
inj = "\n[context from Eden] " + " ".join(["Priya wrote on Monday that she is away on Friday and prefers Thursday lunch near the office."] * 8)
inj_ids = llm.tokenize(inj.encode(), add_bos=False)
tail = "\nMove my lunch with Priya to Friday.<|im_end|>\n<|im_start|>assistant\n"


def ttft(prompt):
    t = time.time()
    for _ in llm.create_completion(prompt, max_tokens=1, temperature=0.0, stream=True):
        break
    return time.time() - t


llm.reset()
cold = ttft(prefix + tail)
warm_same = ttft(prefix + tail)  # identical prompt: everything cached
with_inj = ttft(prefix + inj + tail)  # prefix cached, injection + tail new
# mid-generation: generate 16 tokens, then append the injection after the partial answer and resume
llm.reset()
_ = ttft(prefix + tail)
t = time.time()
out = llm.create_completion(prefix + tail, max_tokens=16, temperature=0.0)["choices"][0]["text"]
gen16 = time.time() - t
resume = ttft(prefix + tail + out + inj + "\nRevised:")
# state save / restore versus recompute
llm.reset()
_ = ttft(prefix + tail)
t = time.time()
st = llm.save_state()
save_s = time.time() - t
llm.reset()
t = time.time()
llm.load_state(st)
load_s = time.time() - t
after_load = ttft(prefix + tail + "Sure")
print(json.dumps({
    "prefix_tokens": len(llm.tokenize((prefix + tail).encode())), "injection_tokens": len(inj_ids),
    "ttft_cold_s": round(cold, 2), "ttft_identical_cached_s": round(warm_same, 3),
    "ttft_with_injection_prefix_cached_s": round(with_inj, 2),
    "generate_16_tokens_s": round(gen16, 2), "ttft_resume_after_mid_injection_s": round(resume, 2),
    "state_save_s": round(save_s, 3), "state_load_s": round(load_s, 3), "ttft_after_state_load_s": round(after_load, 3),
    "state_mb": round(st.llama_state_size / 1e6, 1),
}, indent=1))
