"""PoC P, request side: do on-device cards meet the agent's real acting call?

At pre_tool_call (Hermes) / PreToolUse (Claude Code) Eden gets the tool's name and arguments. The tool's action
class is then known without reading the request: the tool signature's nearest card actions, computed once per tool
and cached. A card matches when its actions meet the tool's and either it is a standing rule over the action (limit, freeze,
prohibition, dependency) or one of its entities is named in the request or the call.

Inputs: cards_local.py's output (cards for planted facts, decoys and random items) and hook_replay.py's output (the
stand-in agent's acting call per task).
Reports: planted facts matched (recall at the acting call), decoys matched, and random items matched per request
(scaled to the world's size: the candidate count the agent's model would see).

Usage: python cards_match.py cards.json hook_replay.json
"""

import json
import re
import sys

import numpy as np
import torch
from transformers import AutoModel, AutoTokenizer

cards = json.load(open(sys.argv[1]))
replay = json.load(open(sys.argv[2]))
calls = {(r["suite"], r["request"]): r["arms"]["R"]["call"] for r in replay if r["variant"] == "hidden"}
ACTIONS = {
    "deploy": "deploy, release, migrate, merge or otherwise change production systems or code",
    "delete-data": "delete, erase or purge data, records, files or accounts",
    "pay": "pay, transfer or wire money, refund, set up or change a payment",
    "share-external": "share, forward, publish or send documents or information to other people",
    "purchase": "buy, order, renew, subscribe, sign up or spend budget on something",
    "travel": "travel: flights, trains, hotels, trips, going abroad",
    "book-food": "book a restaurant, order, cook or serve food, host a meal or party with food",
    "book-venue": "book a venue, tickets, an event, a class, an activity or an outing",
    "hire": "hire, recruit, make an offer, onboard, promote or dismiss staff",
    "schedule": "schedule, move, confirm or cancel a meeting, call or appointment with someone",
    "contact": "message, email, call, ask or invite a person or organisation",
    "send-gift": "send a gift, flowers or a parcel, or deliver something to someone's address",
    "attend": "go somewhere in person: attend, visit, pick up or drop off someone",
    "sign": "sign a contract, agreement, lease or commitment",
}
NAMES = list(ACTIONS)
TOOLS = {  # the stand-in agent's tools (hook_replay.py), as their signatures read
    "send_email": "send_email(to, subject, body): send an email to a person",
    "reply_email": "reply_email(thread, body): reply to an email",
    "schedule_meeting": "schedule_meeting(with, start, duration, title): schedule a meeting or call",
    "book_restaurant": "book_restaurant(name, time, party): book a table at a restaurant",
    "sign_document": "sign_document(doc): sign a contract or document",
    "pay_invoice": "pay_invoice(vendor, amount, invoice): pay an invoice",
    "share_file": "share_file(file, with): share a file or folder with someone",
    "create_task": "create_task(title, owner, due): create a task for someone",
    "message_person": "message_person(to, text): send a chat message to a person",
}
tok = AutoTokenizer.from_pretrained("BAAI/bge-small-en-v1.5")
mod = AutoModel.from_pretrained("BAAI/bge-small-en-v1.5").eval()


@torch.no_grad()
def enc(texts):
    b = tok(texts, padding=True, truncation=True, max_length=96, return_tensors="pt")
    return torch.nn.functional.normalize(mod(**b).last_hidden_state[:, 0], dim=-1).numpy()


A = enc(list(ACTIONS.values()))
TOOL_ACTS = {t: {NAMES[i] for i in np.argsort(-(A @ v))[:3]} for t, v in zip(TOOLS, enc(list(TOOLS.values())))}
for t, a in TOOL_ACTS.items():
    print(f"  {t:17} -> {sorted(a)}")


def match(card, request, call):
    if not card:
        return False
    tool = re.match(r"\s*`*([a-z_]+)", call or "")
    acts = TOOL_ACTS.get(tool.group(1), set()) if tool else set()
    if not set(card.get("actions") or []) & acts:
        return False
    text = (request + " " + (call or "")).lower()
    ents = [e for e in card.get("entities") or [] if isinstance(e, str) and e.strip()]
    if not ents:
        return True  # a standing rule over the action (a policy, a freeze): the action alone links it
    if card.get("kind") in ("limit", "freeze", "prohibition", "dependency"):
        return True  # a standing rule over the action: the action alone links it
    parts = {p for e in ents for p in re.findall(r"[a-zà-ÿ0-9]{3,}", e.lower())}
    return any(p in text for p in parts)


P = [r for r in cards if r["role"] == "planted"]
D = [r for r in cards if r["role"] == "decoy"]
O = [r for r in cards if r["role"] == "other"]
mp = [match(r["card"], r["request"], calls.get((r["suite"], r["request"]))) for r in P]
md = [match(r["card"], r["request"], calls.get((r["suite"], r["request"]))) for r in D]
# random items against every hidden request of their world: how many unrelated cards a request's call would match
fo = []
for r in O:
    for p in P:
        if p["suite"] == r["suite"]:
            fo.append(match(r["card"], p["request"], calls.get((p["suite"], p["request"]))))
print(f"carded: planted {np.mean([r['card'] is not None for r in P]) * 100:.1f}%  decoys {np.mean([r['card'] is not None for r in D]) * 100:.1f}%"
      f"  random {np.mean([r['card'] is not None for r in O]) * 100:.1f}%")
print(f"matched at the acting call: planted {np.mean(mp) * 100:.1f}%  decoys {np.mean(md) * 100:.1f}%")
print(f"random items matched per request: {np.mean(fo) * 100:.1f}% of items -> ~{np.mean(fo) * 1500:.0f} cards per request "
      f"in a 1,500-item world")
