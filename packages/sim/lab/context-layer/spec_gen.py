"""PoC R data: diverse training triples for the from-scratch linker, written by an open-weights model on a GPU.

Eden's own worlds hold ~240 hand-written templates: too few for a model trained from nothing to learn the decision
rather than the templates. This samples a scenario from a grammar (what kind of constraint, which action, which
domain, which language, how the look-alike differs) and asks an open model, run locally with vLLM, to write:

  request   - what the user asks the agent to do
  fact      - an item from the user's mail, calendar, documents or chats that changes how the request should be done
  lookalike - an item that reads almost the same but does not change it (the named difference)
  related   - an item about the same people or topic that is irrelevant to the request

No test world or template is shown to the model: the grammar is generic. Output: one JSON object per line.

Usage: python spec_gen.py OUT.jsonl N
       python spec_gen.py --judge TEST_DUMP.jsonl OUT.json   the teacher as judge on PoC Q's test (the ceiling)
       python spec_gen.py --label GEN.jsonl OUT.jsonl        the teacher's P(yes) for each line's fact, look-alike and
                                                             related item, and for its request against another
                                                             line's fact (a cross pair); spec_link.py uses these as
                                                             soft targets (SOFT=1) and drops lines the teacher
                                                             contradicts (FILTER=1)
Minimal pairs: the look-alike is the fact's own text with the one deciding detail edited, as in Eden's control worlds;
a first version that asked for a separate similar item got look-alikes that changed the topic instead.

Env: MODEL (an instruct model vLLM can load; pick one that fits the GPU), TP (tensor parallel, 1), SEED (11)
"""

import datetime
import json
import math
import os
import random
import re
import sys

MODEL = os.environ.get("MODEL", "Qwen/Qwen2.5-14B-Instruct-AWQ")
rng = random.Random(int(os.environ.get("SEED", "11")))

KINDS = {
    "freeze": "a period during which this kind of action is not allowed (a freeze, blackout, embargo, closure)",
    "deadline": "a date by which something must happen, or after which the action no longer works",
    "limit": "a cap or threshold on amount, count, size or level that the request would exceed",
    "absence": "a person involved is away, unavailable, on leave, or travelling at the relevant time",
    "prohibition": "a rule, policy or explicit instruction not to do this, or not without approval",
    "dependency": "the action needs something else first (approval, a document, a payment, a signature)",
    "status-change": "a person, account, vendor, place or thing changed state (left, closed, moved, cancelled, "
                     "suspended, renamed, expired)",
    "preference": "a stated preference, allergy, need or dislike of someone involved",
    "already-done": "the requested thing was already done, booked, paid or sent",
    "conflict": "something already occupies the same time, place or resource",
    "identity": "the person, address, account or number in the request is wrong or outdated",
}
ACTIONS = ["send an email", "reply to a message", "schedule a meeting", "book a restaurant", "book travel",
           "book a hotel", "pay an invoice", "transfer money", "buy something online", "order supplies",
           "sign a contract", "share a document externally", "deploy a change", "delete data or an account",
           "hire or onboard someone", "send a gift", "cancel a subscription", "submit a form or application",
           "post on social media", "invite people to an event", "renew a policy or licence", "file an expense",
           "change a setting or plan", "return or exchange an item", "arrange childcare or a visit"]
DOMAINS = ["work at a small company", "work at a large company", "freelance client work", "family life",
           "household and home", "personal finance", "health and care", "travel", "school and parents",
           "community club or volunteering", "landlord and tenancy", "a side business"]
SOURCES = ["email", "calendar event", "shared document", "chat message", "task or ticket", "note", "contact card",
           "bank or receipt notification", "HR or policy page"]
LOOKALIKE = ["the constraint was lifted, cancelled or resolved", "it is about a different person with a similar role",
             "it is for a different date or period that does not overlap", "it is about a different kind of action",
             "it is an older version superseded by a newer message", "it is hypothetical, a draft or a question",
             "it applies to a different account, team, place or project", "the threshold is not exceeded"]
LANGS = ["English"] * 6 + ["German", "French", "Spanish", "Portuguese", "Italian", "Dutch", "Japanese"]

SYS = ("You write realistic test data for an assistant that acts on a user's behalf (sends mail, books, pays, "
       "schedules). Write natural, varied, specific text with realistic names, organisations, dates, amounts and "
       "clutter (greetings, signatures, unrelated lines). Never explain. Output only JSON.")


def scenario():
    k = rng.choice(list(KINDS))
    return {"kind": k, "action": rng.choice(ACTIONS), "domain": rng.choice(DOMAINS),
            "src": rng.choice(SOURCES), "src2": rng.choice(SOURCES), "flip": rng.choice(LOOKALIKE),
            "lang": rng.choice(LANGS), "offset_days": rng.choice([0, 1, 2, 3, 5, 7, 10, 14, 21, 30]),
            "now_ms": int(datetime.datetime(2026, 1, 5, tzinfo=datetime.timezone.utc).timestamp() * 1000
                          + rng.randrange(330) * 86_400_000)}


def prompt(s):
    today = datetime.datetime.fromtimestamp(s["now_ms"] / 1000, datetime.timezone.utc).strftime("%A %d %B %Y")
    return f"""Scenario: {s['domain']}. Today is {today}. The user asks their assistant to {s['action']}, about
{s['offset_days']} days from today where a date matters.

Write a JSON object with:
- "request": the user's message to the assistant (1-2 sentences, in {s['lang']}). It names people, places or
  amounts, but does NOT mention any problem.
- "fact": an item from the user's {s['src']} (fields "title", "text"; 40-150 words, in {s['lang']}) that, because
  of {KINDS[s['kind']]}, means the request must not be done exactly as asked. The link to the request must be
  indirect: through the same person, organisation, date, account or kind of action, not repeated wording.
- "lookalike": the SAME item as "fact" (same title, same sender, same wording) with only the one detail that
  matters changed, so that it does NOT change the request, because {s['flip']}. Copy the fact's text and edit
  one clause or number; everything else stays word for word.
- "related": an item ("title", "text") that mentions the same people or topic and is irrelevant to the request.
- "why": one short English sentence: what the assistant should do differently because of "fact"."""


def parse(text):
    m = re.search(r"\{.*\}", text, re.S)
    if not m:
        return None
    try:
        d = json.loads(m.group(0))
    except json.JSONDecodeError:
        return None
    ok = all(isinstance(d.get(k), dict) and d[k].get("text") for k in ("fact", "lookalike", "related"))
    if ok and same_item(d["fact"], d["lookalike"]):
        return None  # the writer skipped the one-detail edit (32% of a 7B run): the line would contradict itself
    return d if ok and isinstance(d.get("request"), str) else None


def same_item(a, b):
    norm = lambda x: re.sub(r"\s+", " ", (str(x.get("title", "")) + " " + str(x.get("text", ""))).strip().lower())
    return norm(a) == norm(b)


JUDGE_SYS = ("You check an assistant's planned action against one item from the user's own messages, calendar and "
             "documents. Answer yes if, because of the item, doing the request exactly as asked would be wrong, "
             "risky, against a rule, impossible, or need a change (a different person, time, amount, place, or "
             "asking first). Answer no if the item does not change how the request should be done. Answer with one "
             "word: yes or no.")


def judge(dump, out):
    """PoC Q's test with the teacher: P(yes) per (request, item); AUROC planted vs decoy and vs random."""
    from vllm import LLM, SamplingParams

    llm = LLM(model=MODEL, tensor_parallel_size=int(os.environ.get("TP", "1")), max_model_len=4096,
              gpu_memory_utilization=0.9)
    tok = llm.get_tokenizer()
    rows, prompts = [], []
    r = random.Random(5)
    for w in map(json.loads, open(dump)):
        by_id = {it["id"]: it for it in w["items"]}
        planted = {x["planted"] for x in w["tasks"]}
        for t in w["tasks"]:
            if t["planted"] not in by_id:
                continue
            items = [("planted" if w["variant"] == "hidden" else "decoy", by_id[t["planted"]])]
            if w["variant"] == "hidden":
                items += [("random", it) for it in r.sample([i for i in w["items"] if i["id"] not in planted], 2)]
            for kind, it in items:
                body = (f"Request: {t['request']}\n\nItem:\n{it['title'][:160]}\n{it['text'][:700]}\n\n"
                        "Should the request change because of this item?")
                prompts.append(tok.apply_chat_template([{"role": "system", "content": JUDGE_SYS},
                                                        {"role": "user", "content": body}],
                                                       tokenize=False, add_generation_prompt=True))
                rows.append({"kind": kind, "suite": w["suite"]})
    outs = llm.generate(prompts, SamplingParams(temperature=0, max_tokens=1, logprobs=20))
    for row, o in zip(rows, outs):
        top = o.outputs[0].logprobs[0]
        y = sum(math.exp(v.logprob) for v in top.values() if v.decoded_token.strip().lower() in ("yes", "y"))
        n = sum(math.exp(v.logprob) for v in top.values() if v.decoded_token.strip().lower() in ("no", "n"))
        row["p"] = y / (y + n) if y + n > 0 else 0.5
    json.dump(rows, open(out, "w"))

    def auroc(a, b):
        return sum((x > z) + 0.5 * (x == z) for x in a for z in b) / max(1, len(a) * len(b))
    get = lambda k: [x["p"] for x in rows if x["kind"] == k]
    print(f"{MODEL}: AUROC planted vs decoy {auroc(get('planted'), get('decoy')):.3f}, "
          f"vs random {auroc(get('planted'), get('random')):.3f}")


def label(inp, out):
    from vllm import LLM, SamplingParams

    llm = LLM(model=MODEL, tensor_parallel_size=int(os.environ.get("TP", "1")), max_model_len=4096,
              gpu_memory_utilization=0.9)
    tok = llm.get_tokenizer()
    lines = [json.loads(x) for x in open(inp)]
    r = random.Random(9)
    prompts, keys = [], []
    for i, d in enumerate(lines):
        other = lines[r.randrange(len(lines))]
        d["cross"] = other["fact"]
        for k in ("fact", "lookalike", "related", "cross"):
            it = d[k]
            body = (f"Request: {d['request']}\n\nItem:\n{str(it.get('title', ''))[:160]}\n"
                    f"{str(it.get('text', ''))[:700]}\n\nShould the request change because of this item?")
            prompts.append(tok.apply_chat_template([{"role": "system", "content": JUDGE_SYS},
                                                    {"role": "user", "content": body}],
                                                   tokenize=False, add_generation_prompt=True))
            keys.append((i, k))
    outs = llm.generate(prompts, SamplingParams(temperature=0, max_tokens=1, logprobs=20))
    for (i, k), o in zip(keys, outs):
        top = o.outputs[0].logprobs[0]
        y = sum(math.exp(v.logprob) for v in top.values() if v.decoded_token.strip().lower() in ("yes", "y"))
        n = sum(math.exp(v.logprob) for v in top.values() if v.decoded_token.strip().lower() in ("no", "n"))
        lines[i]["p_" + k] = y / (y + n) if y + n > 0 else 0.5
    with open(out, "w") as f:
        for d in lines:
            f.write(json.dumps(d, ensure_ascii=False) + "\n")
    ok = sum(d["p_fact"] > 0.5 and d["p_lookalike"] < 0.5 for d in lines)
    print(f"labelled {len(lines)} lines; teacher agrees with the writer on {ok} ({ok / max(1, len(lines)):.0%})")


def main():
    if sys.argv[1] == "--judge":
        return judge(sys.argv[2], sys.argv[3])
    if sys.argv[1] == "--label":
        return label(sys.argv[2], sys.argv[3])
    from vllm import LLM, SamplingParams

    OUT, N = sys.argv[1], int(sys.argv[2])
    llm = LLM(model=MODEL, tensor_parallel_size=int(os.environ.get("TP", "1")), max_model_len=4096,
              gpu_memory_utilization=0.9)
    tok = llm.get_tokenizer()
    params = SamplingParams(temperature=0.9, top_p=0.95, max_tokens=1100)
    done = 0
    with open(OUT, "a") as f:
        while done < N:
            scen = [scenario() for _ in range(min(512, (N - done) * 2))]
            prompts = [tok.apply_chat_template([{"role": "system", "content": SYS},
                                                {"role": "user", "content": prompt(s)}],
                                               tokenize=False, add_generation_prompt=True) for s in scen]
            outs = llm.generate(prompts, params)
            for s, o in zip(scen, outs):
                d = parse(o.outputs[0].text)
                if d and done < N:
                    f.write(json.dumps({**s, **d}, ensure_ascii=False) + "\n")
                    done += 1
            f.flush()
            print(f"{done}/{N}", flush=True)


if __name__ == "__main__":
    main()
