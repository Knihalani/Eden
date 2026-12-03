"""Renderer-held-out natural retrieval rows: formats deliberately absent from natural training data."""
import argparse,json,random,sys
from pathlib import Path
sys.path.insert(0,str(Path(__file__).parent))
import gen_natural as G

def item_lines(r, shape, title, body):
    if shape=='numbered': return [f"{r.randint(1,9)}. {title} — {body}"]
    if shape=='jsonl': return [json.dumps({'score':round(r.random(),3),'title':title,'snippet':body},ensure_ascii=False)]
    if shape=='table': return [f"| {title} | {body} | {r.choice(G.SOURCES)} |"]
    if shape=='digest': return [f"* {title}",f"  {body}"]
    return [f"RESULT {title}\n  {body}".split('\n')[0],f"  {body}"]

def row(r,ident,split):
    f=G.fact(r); pair=r.random()<.2; facts=[f]
    if pair:
        a,b=sorted((G.clockv(r),G.clockv(r)))
        facts=[
          {'kind':'time','topic':f['topic'],'org':f['org'],'value':f'{a}–{b}','question':f['question'],'text':f"The {f['topic']} runs from {a} to {b}."},
          {'kind':'rate','topic':f['topic'],'org':f['org'],'value':'a revised premium rate','question':f['question'],'text':f"Shifts in the {f['topic']} are paid at a revised premium rate."},
        ]
    null=r.random()<.18 and not pair; shape=r.choice(['numbered','jsonl','table','digest'])
    blocks=[]
    for _ in range(r.randint(8,24)):
        title=r.choice(['General admin','Routine notice','Weekly digest','FYI',r.choice(G.TOPICS).title()])
        blocks.append(('noise',title,G.noise_sentence(r)+' '+G.filler(r)))
    if not null:
        for pf in facts:
            blocks.insert(r.randint(0,len(blocks)),('positive',pf['topic'].title()+' update',G.evidence_body(r,pf['text'])))
    hard=G.wrong_fact(r,facts[0])
    if r.random()<.72:
        blocks.insert(r.randint(0,len(blocks)),('hard',('Older ' if 'superseded' in hard['text'] else '')+hard['topic'].title()+' note',G.evidence_body(r,hard['text'])))
    lines=[]; positive=[]; support=[]; hardn=[]; required={}
    for kind,title,body in blocks:
        ls=item_lines(r,shape,title,body)
        start=len(lines); lines.extend(ls)
        # The fact is on the single dense line for numbered/jsonl/table, and on the indented continuation for digest.
        at=start+(1 if shape=='digest' and len(ls)>1 else 0)
        if kind=='positive':
            positive.append(at)
            if shape=='digest' and len(ls)>1: support.append(start)
            for pf in facts:
                if pf['text'] in lines[at]: required.setdefault(str(at),[]).append(pf['text'])
        elif kind=='hard': hardn.append(at)
    q=facts[0]['question'] if r.random()<.62 else G.indirect_question(r,facts[0])
    if pair: q=r.choice([f"Check the {facts[0]['topic']}: what are the hours and does the rate change?",f"Can I accept the {facts[0]['topic']} if the rate is acceptable?"])
    q=G.adapt_intent(r,q,facts[0]['topic'])
    return {'id':f'{split}-anti-{ident}','split':split,'family':'anti-'+shape,'tool':r.choice(['read_file','search','mcp__sources__search_drive']),'intent':q,'args':json.dumps({'query':q}),'output':'\n'.join(lines),'positive':sorted(positive),'support':sorted(support),'hard_negative':sorted(hardn),'none':null,'required_spans':required}

def main():
    ap=argparse.ArgumentParser(); ap.add_argument('--out',required=True); ap.add_argument('--count',type=int,default=800); ap.add_argument('--seed',type=int,default=301); ap.add_argument('--split',default='dev'); ap.add_argument('--unseen',action='store_true')
    a=ap.parse_args(); r=random.Random(a.seed)
    if a.unseen:
        G.TOPICS[:]=sorted(G.UNSEEN_TOPIC_SET)
        G.PROJECTS[:]=['Brightline','Cedar Grove','OpenReach','North Clinic','Aster Bank','Blue Lane','Orbit Travel','Greenway']
    with open(a.out,'w') as fh:
        for i in range(a.count): fh.write(json.dumps(row(r,i,a.split))+'\n')
if __name__=='__main__': main()
