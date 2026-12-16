"""PoC R3: teach the from-scratch linker to read before it learns the decision.

PoC R's linker reaches 96-99% recall with keys but cannot tell "the cert came through, the date holds" from "the
10 Nov date is off" (AUROC 0.63): 2,730 examples cannot teach a network from nothing to read. This pretrains the same
network (same canonicalised, hashed, vocabulary-free input) with masked-word prediction on public text of the right
kind: the Enron mail corpus (public, ~500k mails), optionally Wikipedia in other languages, and the items of Eden's
training worlds (unlabelled). spec_link.py then starts from this checkpoint (INIT=path).

Target of each masked position: the hashed id of the word (65k buckets), whole words masked at 15%.

Usage: python spec_pretrain.py OUT.pt ENRON_MAILDIR [TRAIN_DUMP.jsonl]
Env: DIM, LAYERS, MAXLEN (as spec_link), STEPS (50000), BATCH (128), LR (5e-4), WIKI (e.g. "de,fr,es,pt,it,nl,ja":
     streams N_WIKI articles per language from the Hugging Face wikimedia/wikipedia dump), N_WIKI (20000),
     MAX_MAILS (300000)
"""

import email
import json
import os
import random
import sys
import time
from email import policy

import torch
import torch.nn as nn
import torch.nn.functional as F

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import spec_link as L  # noqa: E402

OUT, MAILDIR = sys.argv[1], sys.argv[2]
DUMP = sys.argv[3] if len(sys.argv) > 3 else ""
STEPS = int(os.environ.get("STEPS", "50000"))
BATCH = int(os.environ.get("BATCH", "128"))
LR = float(os.environ.get("LR", "5e-4"))
random.seed(1)


def enron_texts(root, limit):
    out = []
    for dp, _, fs in os.walk(root):
        for f in fs:
            try:
                with open(os.path.join(dp, f), "rb") as fh:
                    m = email.message_from_binary_file(fh, policy=policy.default)
                body = m.get_body(preferencelist=("plain",))
                text = body.get_content() if body else ""
            except Exception:
                continue
            text = text.split("-----Original Message-----")[0].strip()
            if 80 < len(text) < 6000:
                out.append((m.get("subject") or "") + "\n" + text)
            if len(out) >= limit:
                return out
    return out


def wiki_texts(langs, n):
    from datasets import load_dataset
    out = []
    for lang in langs:
        ds = load_dataset("wikimedia/wikipedia", f"20231101.{lang}", split="train", streaming=True)
        for i, row in enumerate(ds):
            if i >= n:
                break
            out.append(row["text"][:4000])
    return out


def dump_texts(path):
    out = []
    for line in open(path):
        w = json.loads(line)
        if w["suite"] in L.TEST_SUITES:
            continue
        out += [it["title"] + "\n" + it["text"] for it in w["items"]]
    return list(set(out))


def windows(text):
    """The text canonicalised as spec_link does (no shared names), cut into MAXLEN-token windows."""
    toks = L.toks(L.canon(text, {}, 739000, 2026, 0))
    step = L.MAXLEN - 2
    return [toks[i:i + step] for i in range(0, max(1, len(toks) - 8), step)]


class MLM(nn.Module):
    def __init__(self):
        super().__init__()
        self.body = L.Linker()
        self.out = nn.Linear(L.DIM, L.BUCKETS)

    def forward(self, flat, off, seg, mask):
        m = self.body
        B, T = seg.shape
        x = m.emb(flat, off).view(B, T, L.DIM) + m.pos.weight[:T][None] + m.seg(seg)
        x = m.enc(x, src_key_padding_mask=~mask)
        return m.norm(x)  # hidden states; logits are taken only at masked positions (a 65k-way softmax everywhere
        # would be a ~6 GB tensor at batch 128)


def main():
    t0 = time.time()
    texts = enron_texts(MAILDIR, int(os.environ.get("MAX_MAILS", "300000")))
    print(f"enron {len(texts)} mails {time.time() - t0:.0f}s", flush=True)
    if os.environ.get("WIKI"):
        w = wiki_texts(os.environ["WIKI"].split(","), int(os.environ.get("N_WIKI", "20000")))
        print(f"wikipedia {len(w)} articles", flush=True)
        texts += w
    if DUMP:
        d = dump_texts(DUMP)
        print(f"eden training items {len(d)}", flush=True)
        texts += d * 3
    random.shuffle(texts)
    wins = [w for t in texts for w in windows(t) if len(w) >= 16]
    print(f"{len(wins)} windows {time.time() - t0:.0f}s", flush=True)

    model = MLM().to(L.DEVICE)
    print(f"params {sum(p.numel() for p in model.parameters()) / 1e6:.1f}M", flush=True)
    opt = torch.optim.AdamW(model.parameters(), lr=LR, weight_decay=0.01)
    sched = torch.optim.lr_scheduler.OneCycleLR(opt, max_lr=LR, total_steps=STEPS, pct_start=0.03)
    mask_id = [L.h("[mask]")]
    t0 = time.time()
    for step in range(STEPS):
        enc, targets = [], []
        for w in random.sample(wins, BATCH):
            ids, tgt = [[L.h("[cls]")]], [-100]
            for tok in w:
                if random.random() < 0.15:
                    ids.append(mask_id if random.random() < 0.8 else L.ids(tok))
                    tgt.append(L.h("W" + tok) if tok[0] not in "@#$" else L.h("S" + tok))
                else:
                    ids.append(L.ids(tok))
                    tgt.append(-100)
            enc.append((ids, [1] * len(ids)))
            targets.append(tgt)
        flat, off, seg, mask = L.batchify(enc)
        T = seg.shape[1]
        y = torch.tensor([t + [-100] * (T - len(t)) for t in targets], device=L.DEVICE)
        with torch.autocast(device_type="cuda", dtype=torch.float16, enabled=L.DEVICE == "cuda"):
            hid = model(flat, off, seg, mask)
            sel = y != -100
            logits = model.out(hid[sel])
            loss = F.cross_entropy(logits.float(), y[sel])
        opt.zero_grad()
        loss.backward()
        nn.utils.clip_grad_norm_(model.parameters(), 1.0)
        opt.step()
        sched.step()
        if step % 1000 == 0 or step == STEPS - 1:
            print(f"step {step} mlm loss {loss.item():.3f} {time.time() - t0:.0f}s", flush=True)
        if step % 10000 == 0 or step == STEPS - 1:
            torch.save(model.body.state_dict(), OUT)


if __name__ == "__main__":
    main()
