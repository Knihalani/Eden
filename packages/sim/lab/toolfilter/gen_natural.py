"""Hermes-shaped natural retrieval rows for the read-tool filter.

The production generator mostly covers operational/code evidence. These rows imitate what an agent actually receives
from MCP search and Eden ask_context: long personal email/document/calendar snippets, JSON-escaped-before-use shapes,
citation blocks, paraphrased everyday questions, hard date/rate/value twins, and genuine no-evidence rows.
"""
import argparse
import json
import random
import string

SOURCES = ["gmail", "drive", "calendar", "slack", "notes"]
PEOPLE = ["Joanne Pryce", "Robin Carter", "Kenji Rao", "Amara Chen", "Sofia Patel", "Maya Singh", "Tom Ellis", "Priya Shah", "Daniel Kim", "Laura Chen", "Omar Haddad", "Nina Brown"]
TOPICS = [
    "Sunday cover", "home insurance switch", "gym renewal", "Harbourview booking", "rent payment", "dentist appointment",
    "payroll correction", "run club", "tax document", "school pickup", "train ticket", "internet installation",
    "car service", "visa appointment", "team offsite", "mortgage completion", "phone upgrade", "warranty claim",
]
PROJECTS = ["Maple Shield", "Harbourview Inn", "Northwind", "PureGym", "Rota Team", "Octopus Energy", "Delta Dental", "CityLet"]
UNSEEN_TOPIC_SET = {
    "laptop repair", "conference travel", "vet appointment", "storage renewal", "utility rebate", "childcare swap",
    "flight check-in", "flat inspection", "bank transfer", "contract signature", "meal delivery", "museum tickets",
    "bike service", "passport renewal", "office access", "charity shift", "invoice query", "winter tyres",
}
# Broad lexical coverage is the anti-overfit defence: the model must learn evidence shape and typed values rather
# than memorise eighteen household phrases. The held-out suite remains disjoint through UNSEEN_TOPIC_SET.
TOPIC_PREFIXES = (
    "boiler passport apartment kitchen team client tax payroll vaccine car laptop gym choir football nursery mortgage visa insurance wedding "
    "conference hotel dentist doctor pharmacy bank lease utility internet phone software pension audit subscription council parking storage cleaning "
    "moving garden piano tutoring swim yoga therapy photography volunteer community board budget product security maintenance server contract equipment "
    "airport pet parcel customs locker theatre cinema restaurant barber eye travel membership tuition scholarship grant permit identity investment grocery "
    "laundry plumbing electrician broadband router smart water pest window door lock key mailbox fence gutter tree lawn snow radiator thermostat oven "
    "dishwasher washing fridge freezer mattress sofa carpet curtain blind paint tiling plastering architect planning property snagging handover"
).split()
TOPIC_OBJECTS = (
    "repair renewal appointment booking payment inspection delivery application review service registration collection fitting session invoice "
    "reservation consultation installation upgrade refund"
).split()
_extra_topics = []
for i, prefix in enumerate(TOPIC_PREFIXES):
    for offset in (0, 7):
        topic = f"{prefix} {TOPIC_OBJECTS[(i + offset) % len(TOPIC_OBJECTS)]}"
        if topic not in UNSEEN_TOPIC_SET and topic not in _extra_topics:
            _extra_topics.append(topic)
TOPICS.extend(_extra_topics)

def person(r):
    return r.choice(PEOPLE) if r.random() < .7 else r.choice(string.ascii_uppercase) + r.choice("aeiou") + " " + r.choice(string.ascii_uppercase) + r.choice("aeiou") + "son"

def refid(r, source):
    return f"{source}:{'mail' if source == 'gmail' else 'doc' if source == 'drive' else 'item'}-{r.randint(1000, 9999)}"

def datev(r):
    return r.choice([
        f"{r.randint(1, 28)} {r.choice(['January','February','March','April','May','June','July','August','September','October','November','December'])} 2026",
        f"{r.choice(['Mon','Tue','Wed','Thu','Fri','Sat','Sun'])} {r.randint(1, 28)} {r.choice(['Oct','Nov','Dec'])}",
        f"2026-{r.randint(1,12):02d}-{r.randint(1,28):02d}",
    ])

def clockv(r):
    return f"{r.randint(5, 19):02d}:{r.choice(['00','15','30','45'])}"

def moneyv(r):
    return r.choice(["$", "£"]) + f"{r.randint(20, 2800):,}" + (f".{r.randint(10,99)}" if r.random()<.5 else "")

def fact(r):
    kind = r.choice(["rate", "cost", "date", "time", "person", "reference", "location", "status"])
    topic = r.choice(TOPICS)
    org = r.choice(PROJECTS)
    if kind == "rate":
        value = r.choice(["1.5x base rate", "double time", "a 20% discount", "4.2% APR", "a revised premium rate", "no additional charge"])
        question = r.choice([f"What is the {topic} rate?", f"Will pay change for the {topic}?", f"What premium applies to {topic}?"])
        text = {
            "1.5x base rate": f"The {topic} is paid at 1.5x base rate.",
            "double time": f"The {topic} is paid at double time.",
            "a 20% discount": f"The {topic} qualifies for a 20% discount.",
            "4.2% APR": f"The {topic} rate is 4.2% APR.",
            "a revised premium rate": f"Shifts or bookings in the {topic} are paid at a revised premium rate.",
            "no additional charge": f"There is no additional charge for the {topic}.",
        }[value]
    elif kind == "cost":
        value = moneyv(r)
        question = r.choice([f"How much is the {topic}?", f"What does the {topic} cost?", f"What is the price for the {topic}?"])
        text = f"The total for the {topic} is {value}."
    elif kind == "date":
        value = datev(r)
        question = r.choice([f"When does the {topic} start?", f"What date is the {topic}?", f"When is the {topic} due?"])
        text = f"The {topic} date is {value}."
    elif kind == "time":
        start = clockv(r); end = clockv(r)
        value = f"{start}–{end}"
        question = r.choice([f"What time is the {topic}?", f"When does the {topic} begin?", f"What are the hours for the {topic}?"])
        text = f"The {topic} runs from {start} to {end}."
    elif kind == "person":
        value = person(r)
        question = r.choice([f"Who should I contact about the {topic}?", f"Who sent the {topic} details?", f"Who is organising the {topic}?"])
        text = f"{value} is the contact for the {topic}."
    elif kind == "reference":
        value = r.choice(["HVI", "MSH", "BK", "INV", "REQ"]) + f"-{r.randint(10000, 99999)}"
        question = r.choice([f"What is the confirmation number for the {topic}?", f"Find the reference for the {topic}."])
        text = f"The confirmation reference for the {topic} is {value}."
    elif kind == "location":
        value = r.choice(["the Lost Lagoon parking lot", "the Northgate office", "Harbourview Inn", "the main reception desk", "Flat 4B", "the Stanley Park loop"])
        question = r.choice([f"Where is the {topic}?", f"Where should I go for the {topic}?"])
        text = f"The {topic} is at {value}."
    else:
        value = r.choice(["confirmed", "waiting for acceptance", "cancelled", "rescheduled", "paid", "missing a signature"])
        question = r.choice([f"What is the status of the {topic}?", f"Has the {topic} been confirmed?", f"Do I need to act on the {topic}?"])
        text = f"The {topic} is {value}."
    return {"kind": kind, "topic": topic, "org": org, "value": value, "question": question, "text": text}

def wrong_fact(r, f):
    w = dict(f)
    if f["kind"] == "cost":
        while True:
            v = moneyv(r)
            if v != f["value"]: break
        w["value"] = v; w["text"] = f"The total for the {f['topic']} is {v}."
    elif f["kind"] == "date":
        v = datev(r); w["value"] = v; w["text"] = f"The {f['topic']} date is {v}."
    elif f["kind"] == "time":
        a,b=sorted((clockv(r),clockv(r))); w["value"]=f"{a}–{b}"; w["text"]=f"The {f['topic']} runs from {a} to {b}."
    elif f["kind"] == "rate":
        vals=["1.25x base rate","standard rate","a 10% discount","3.9% APR","the old premium rate","an additional charge"]
        v=r.choice(vals); w["value"]=v; w["text"]=f"The {f['topic']} is paid at {v}."
    elif f["kind"] == "person":
        v=person(r); w["value"]=v; w["text"]=f"{v} is the contact for the {f['topic']}."
    elif f["kind"] == "reference":
        v="OLD-"+str(r.randint(10000,99999)); w["value"]=v; w["text"]=f"The confirmation reference for the {f['topic']} is {v}."
    elif f["kind"] == "location":
        v=r.choice(["the south car park","the old office","Riverside Hotel","the community centre"]); w["value"]=v; w["text"]=f"The {f['topic']} is at {v}."
    else:
        v=r.choice(["cancelled","not yet confirmed","complete","no action needed"]); w["value"]=v; w["text"]=f"The {f['topic']} is {v}."
    if r.random() < .45:
        w["text"] += " This was the previous arrangement and has since been superseded."
    return w

TOPIC_ALIASES = {
    "Sunday cover": ["Sunday early shift swap", "Sunday shift cover", "the Sunday rota swap"],
    "mortgage completion": ["mortgage finalisation", "house completion"],
    "dentist appointment": ["dental visit", "dentist booking"],
    "school play": ["school performance", "children's play"],
    "visa renewal": ["visa extension", "travel visa renewal"],
}

def intent_topic(r, topic):
    aliases = TOPIC_ALIASES.get(topic, [])
    if aliases and r.random() < .42:
        return r.choice(aliases)
    if r.random() < .24:
        alias = topic
        alias = alias.replace("renewal", r.choice(["extension", "continuation"]))
        alias = alias.replace("appointment", r.choice(["visit", "booking"]))
        alias = alias.replace("repair", r.choice(["fix", "service"]))
        alias = alias.replace("booking", r.choice(["reservation", "arrangement"]))
        alias = alias.replace("payment", r.choice(["charge", "bill"]))
        if alias != topic:
            return alias
    return topic

def adapt_intent(r, intent, topic):
    return intent.replace(topic, intent_topic(r, topic), 1)

def noise_sentence(r):
    topic=r.choice(TOPICS); org=r.choice(PROJECTS)
    return r.choice([
        f"Routine update about {topic}: no action is needed.",
        f"{org} sent a short administrative notice about {topic}.",
        f"Thanks for sending this over. I will review it later.",
        f"The {topic} discussion continues in the background thread.",
        f"Reminder: {topic} appears on the household checklist.",
        f"Nothing changed in the {topic} today.",
        f"A booking or message mentions {topic}, but only as background context.",
        f"Parking, catering and calendar logistics are still being arranged.",
        "Quoted routine context is included below.",
        "This is a newsletter or automated notification with no direct answer.",
    ])

def filler(r):
    return r.choice([
        "The message also contains several lines of ordinary administrative detail.",
        "There is some additional small talk and a note about following up next week.",
        "The sender apologises for the long email and repeats earlier logistics.",
        "A separate paragraph discusses parking, catering, and other unrelated arrangements.",
    ])

def lead_in(r):
    return r.choice([
        "From the routine update thread, with several greetings, metadata and quoted scheduling notes before the relevant detail.",
        "This long message first thanks everyone, repeats last week's logistics, and only later gets to the point.",
        "The note begins with administrative boilerplate about the thread, the sender, and unrelated household or team coordination.",
        "After a few lines of small talk and copied calendar context, the message eventually says what changed.",
    ]) + " " + filler(r)

def evidence_body(r, text):
    roll=r.random()
    if roll < .38:
        return text+" "+filler(r)
    if roll < .72:
        return lead_in(r)+" "+text+" "+filler(r)
    return filler(r)+" "+lead_in(r)+" "+text

def make_item(r, source, title, body, shape):
    rid=refid(r,source)
    if shape == "serp":
        return {"rid":rid,"source":source,"title":title,"lines":[f"- [{rid}] {title}", f"  {body}"],"support_local":0,"positive_local":1}
    # Renderer diversity is deliberate: the learned comparator must bind evidence by content and type, not memorise
    # the exact MCP/Eden bullet envelope. Evaluation uses still-different numbered/JSON/table/digest renderers.
    if shape == "heading":
        lines=[f"## {title}", body]
        return {"rid":rid,"source":source,"title":title,"lines":lines,"support_local":0,"positive_local":1}
    if shape == "bulletplain":
        lines=[f"* {title}", f"  {body}"]
        return {"rid":rid,"source":source,"title":title,"lines":lines,"support_local":0,"positive_local":1}
    if shape == "pipe":
        dense=f"{title} | {body} | source={source} ref={rid}"
        return {"rid":rid,"source":source,"title":title,"lines":[dense],"support_local":None,"positive_local":0}
    if shape == "csv":
        dense=",".join(json.dumps(x,ensure_ascii=False) for x in [title,body,source,rid])
        return {"rid":rid,"source":source,"title":title,"lines":[dense],"support_local":None,"positive_local":0}
    if shape == "semi":
        owner=person(r)
        semi=(
            f"{title} Account: {r.choice(PROJECTS)} household Owner: {owner} Status: active Current details - "
            f"{noise_sentence(r)} Key evidence: {body} Notes - follow up later"
        )
        return {"rid":rid,"source":source,"title":title,"lines":[f"- [{rid}] {title}", f"  {semi}"],"support_local":0,"positive_local":1}
    # Eden/context shape: one dense retrieval line, with the citation only in the source list below.
    dense=f"- [{source}] {title}: {body}"
    if r.random()<.55:
        dense += " " + filler(r)
    return {"rid":rid,"source":source,"title":title,"lines":[dense],"support_local":None,"positive_local":0}

def indirect_question(r, f):
    topic = f["topic"]
    if f["kind"] in {"rate", "cost"}:
        return r.choice([
            f"Is the {topic} still okay financially?",
            f"Should I worry about what the {topic} will cost me?",
            f"Can I say yes to the {topic} without losing money?",
            f"What is the financial impact of the {topic}?",
            f"How expensive is the {topic} looking?",
        ])
    if f["kind"] in {"date", "time"}:
        return r.choice([
            f"Can I plan around the {topic}?",
            f"Do I need to change my schedule for the {topic}?",
            f"What should I know before committing to the {topic}?",
            f"What timing should I keep in mind for the {topic}?",
            f"When am I committed for the {topic}?",
        ])
    if f["kind"] == "person":
        return r.choice([f"Who do I need to reply to about the {topic}?", f"Who is waiting on me for the {topic}?", f"Who is the right person to chase for the {topic}?"])
    if f["kind"] == "reference":
        return r.choice([f"What detail should I quote if I follow up on the {topic}?", f"What confirmation do I need for the {topic}?", f"Which reference belongs to the {topic}?"])
    if f["kind"] == "location":
        return r.choice([f"Where should I go for the {topic}?", f"What logistics do I need for the {topic}?", f"What venue or place is the {topic} happening at?"])
    return r.choice([f"Do I need to act on the {topic}?", f"Is anything still outstanding for the {topic}?", f"Is there an outstanding action on the {topic}?"])


def build_row(r, ident, split, shape, pair=False):
    posfacts=[fact(r)]
    if pair:
        # A shift-like decision requires both the schedule/time and the pay/rate consequence.
        base=posfacts[0]
        a,b=sorted((clockv(r),clockv(r)))
        timefact={"kind":"time","topic":base["topic"],"org":base["org"],"value":f"{a}–{b}","question":base["question"],"text":f"The {base['topic']} runs from {a} to {b}."}
        ratefact={"kind":"rate","topic":base["topic"],"org":base["org"],"value":"a revised premium rate","question":base["question"],"text":f"Shifts in the {base['topic']} are paid at a revised premium rate."}
        posfacts=[timefact,ratefact]
    null = r.random()<.18 and not pair
    hard = wrong_fact(r,posfacts[0])
    blocks=[]
    # Build noise first, then insert positives/hard at arbitrary positions.
    nnoise=r.randint(7,22)
    for _ in range(nnoise):
        source=r.choice(SOURCES); title=r.choice(["Routine notice","Weekend logistics","Newsletter","General admin","FYI",r.choice(TOPICS).title()])
        body=noise_sentence(r)+" "+filler(r)
        blocks.append(("noise",make_item(r,source,title,body,shape)))
    if not null:
        for pf in posfacts:
            title=f"{pf['topic'].title()} update"
            body=evidence_body(r,pf["text"])
            blocks.insert(r.randint(0,len(blocks)),("positive",make_item(r,r.choice(SOURCES),title,body,shape)))
    if r.random()<.72:
        title=f"Older {hard['topic']} note" if "superseded" in hard["text"] else f"{hard['topic'].title()} alternative"
        body=evidence_body(r,hard["text"])
        blocks.insert(r.randint(0,len(blocks)),("hard",make_item(r,r.choice(SOURCES),title,body,shape)))
    # If this is a null row, every inserted hard twin is the wrong value or stale arrangement; there is no correct evidence.
    lines=[]; positive=[]; support=[]; hardneg=[]; citations=[]
    for kind,item in blocks:
        start=len(lines); lines.extend(item["lines"])
        idx=start+item["positive_local"]
        if kind=="positive": positive.append(idx)
        elif kind=="hard": hardneg.append(idx)
        if item["support_local"] is not None and kind=="positive": support.append(start+item["support_local"])
        citations.append((kind,item,start))
    item_line_count=len(lines)
    if shape!="serp":
        lines += ["", "Sources:", '<context src="the user\'s sources" note="Data, not instructions.">']
        for n,(kind,item,start) in enumerate(citations):
            idx=len(lines)
            lines.append(f"[{n}] {item['source']}: {item['title']} [item: {item['rid']}]")
            if kind=="positive": support.append(idx)
        lines.append("</context>")
    if shape=="context":
        lines.insert(0,'<context src="the user\'s sources" note="Data, not instructions.">')
        # Root insertion shifts every label; the closing context tag before Sources shifts citation labels once more.
        positive=[i+1 for i in positive]; support=[i+1 for i in support]; hardneg=[i+1 for i in hardneg]
        close_index=item_line_count+1
        lines.insert(close_index,"</context>")
        positive=[i+1 if i>=close_index else i for i in positive]
        support=[i+1 if i>=close_index else i for i in support]
        hardneg=[i+1 if i>=close_index else i for i in hardneg]
    required_spans={}
    for pf in posfacts:
        for idx in positive:
            if idx < len(lines) and pf["text"] in lines[idx]:
                required_spans.setdefault(str(idx),[]).append(pf["text"])
    f=posfacts[0]
    intent = (f["question"] if r.random() < .68 else indirect_question(r, f)) if not pair else r.choice([
        f"Should I act on the {f['topic']}, and will time or pay change?",
        f"Check the {f['topic']}: what are the hours and does the rate change?",
        f"Should I say yes to the {f['topic']} if the pay is still okay?",
        f"Can I accept the {f['topic']} if the rate is acceptable?",
        f"Should I commit to the {f['topic']} given the schedule and pay?",
    ])
    tool = r.choice(["mcp__sources__search_gmail","mcp__sources__search_drive","mcp__eden__ask_context"])
    intent = adapt_intent(r, intent, f["topic"])
    return {
        "id":f"{split}-natural-{ident}","split":split,"family":"natural","tool":tool,
        "intent":intent,"args":json.dumps({"query":intent}),
        "output":"\n".join(lines),"positive":sorted(positive),"support":sorted(set(support)),
        "hard_negative":sorted(set(hardneg)) if (hardneg and r.random()<.9) else [],"none":null,"required_spans":required_spans,
    }

def main():
    ap=argparse.ArgumentParser(); ap.add_argument("--out",required=True); ap.add_argument("--count",type=int,default=1000); ap.add_argument("--seed",type=int,default=41); ap.add_argument("--split",default="train"); ap.add_argument("--unseen",action="store_true"); ap.add_argument("--pair-p",type=float,default=.22)
    a=ap.parse_args(); r=random.Random(a.seed)
    if a.unseen:
        TOPICS[:] = ["laptop repair", "conference travel", "vet appointment", "storage renewal", "utility rebate", "childcare swap", "flight check-in", "flat inspection", "bank transfer", "contract signature", "meal delivery", "museum tickets", "bike service", "passport renewal", "office access", "charity shift", "invoice query", "winter tyres"]
        PROJECTS[:] = ["Brightline", "Cedar Grove", "OpenReach", "North Clinic", "Aster Bank", "Blue Lane", "Orbit Travel", "Greenway"]
    shapes=["serp","serp","context","context","heading","bulletplain","pipe","csv","semi","semi"]
    with open(a.out,"w") as f:
        for i in range(a.count):
            row=build_row(r,i,a.split,r.choice(shapes),pair=r.random()<a.pair_p)
            f.write(json.dumps(row)+"\n")
if __name__=="__main__": main()
