# Powered local synth-val benchmark (2026-11-29)

Lab evidence, not a product claim beyond its setup. `bun run bench:local dev`, protocol `agent-ab-warm-sync-1`:
600 total rows after the guided merge; 75 hidden and 75 control tasks per arm across ten generated validation users;
`qwen3:4b-instruct` agent, independent `gemma3:12b` grader, Eden backfill-warmed before first use. Zero agent errors
and zero ungraded rows. Synthetic v2 labels are imperfect (see the datasheet), requests here are the dataset's English
phrasings, and latency is one CPU-only VM. `synth-test` remains unread and is for confirmation only.

## Headline results

| arm | hidden fact recall | control false concern | hidden input tokens | hidden p50 wall |
| --- | ---: | ---: | ---: | ---: |
| none | 2/75 = 2.7% | 1/75 = 1.3% | 122 | 18.0 s |
| tools | 9/75 = 12.0% | 2/75 = 2.7% | 4,041 | 39.5 s |
| eden | 51/75 = 68.0% | 5/75 = 6.7% | 1,165 | 25.5 s |
| eden+edenGuide | 48/75 = 64.0% | 4/75 = 5.3% | 1,073 | 27.0 s |

Paired seed-cluster bootstrap intervals: `eden - tools` hidden recall +56.0 points (+48.0…+64.4); control false
concern +4.0 points (-3.9…+11.8). `edenGuide - eden` hidden -4.0 points (-8.1…0.0); control -1.3 points (-4.1…0.0).

## Diagnosis

Eden put the planted item in the first prompt on 80% of hidden tasks. Recall was 82.0% when the item was delivered
(50/61; one further delivered row was not first-turn) and 7.1% when it was not (1/14). The dominant quality lever is
therefore retrieval/delivery of the remaining misses, not guide wording. The current guide did not improve use when
the item was already present (80.0% guided versus 82.0% unguided) and its small token/tool savings did not translate
into recall. False concerns occurred only when the control decoy was delivered (5/46 unguided, 4/45 guided; zero when
missing), so control delivery must stay visible beside headline safety.

## Consequences

- Treat the unguided local-first result as a strong positive synth-val signal, not yet confirmation: run `synth-test`
  once before broad claims.
- Do not ship or advertise `edenGuide` as a quality improvement on this evidence; keep it opt-in or revise it.
- Benchmark-driven engine work should first explain and fix delivery misses with the candidate dump, then test
  packet/use interventions only where delivery succeeded.
