"""Query-paraphrase-held-out evaluation rows derived from natural unseen rows.

The replacement questions deliberately avoid the interrogative templates used in training. They test whether evidence
type binding is semantic rather than a memorised question-form/answer-type association.
"""
import json,re,sys

def derive(span):
    m=re.search(r'The (.+?) runs from ',span)
    if m: return m.group(1),'time'
    m=re.search(r'The (.+?) date is ',span)
    if m: return m.group(1),'date'
    m=re.search(r'The total for the (.+?) is ',span)
    if m: return m.group(1),'cost'
    m=re.search(r'The (.+?) is paid at|Shifts or bookings in the (.+?) are paid|Shifts in the (.+?) are paid',span)
    if m: return next(x for x in m.groups() if x),'rate'
    m=re.search(r'(.+) is the contact for the (.+?)\.',span)
    if m: return m.group(2),'person'
    m=re.search(r'The confirmation reference for the (.+?) is ',span)
    if m: return m.group(1),'reference'
    m=re.search(r'The (.+?) is at ',span)
    if m: return m.group(1),'location'
    m=re.search(r'The (.+?) is (?:confirmed|waiting|cancelled|rescheduled|paid|missing)',span)
    if m: return m.group(1),'status'
    return None,None

def paraphrase(topic,kind):
    if kind in {'time','date'}: return f"Will the {topic} interfere with anything I already planned?"
    if kind in {'cost','rate'}: return f"Is the {topic} financially safe to agree to?"
    if kind=='person': return f"Whose reply am I looking for about the {topic}?"
    if kind=='reference': return f"What should I paste into the follow-up form for the {topic}?"
    if kind=='location': return f"What should I put into the calendar invite location for the {topic}?"
    return f"Is the {topic} still hanging over me?"

def convert(src,dst):
    with open(dst,'w') as out:
        for line in open(src):
            row=json.loads(line); spans=row.get('required_spans') or {}
            topic=kind=None
            for vals in spans.values():
                for sp in vals:
                    topic,kind=derive(sp)
                    if topic: break
                if topic: break
            if topic:
                q=paraphrase(topic,kind)
                row['intent']=q; row['args']=json.dumps({'query':q})
                row['id'] += '-paraphrase'; row['family'] += '-paraphrase'
            out.write(json.dumps(row)+'\n')
if __name__=='__main__': convert(sys.argv[1],sys.argv[2])
