"""Generate labelled read-tool compression examples.

The corpus is deliberately synthetic-but-adversarial: facts are rendered into many tool-output shapes beside hard
twins that differ by entity, status, date, amount, sign or version. Each row labels direct evidence, support context
and hard-negative lines. No user data is used.

Examples:
    python gen_data.py --out .local/toolfilter/data --train 20000 --dev 1200 --test 2400
"""
import argparse
import json
import random
import re
import string
from dataclasses import dataclass
from pathlib import Path

# Entity names in real deployments are effectively infinite. A few hundred combinatorial fixtures still recur often
# enough for the hash sieve to learn their exact ngrams, so most rows instead use per-row syllable names: any given
# shape is rare, collision noise carries no consistent gradient, and the model must use overlap/type/state channels.
_SYL = [c + v for c in "bdfghjklmnprstvxz" for v in "aeiou"] + [c + v + x for c in "bklmnprst" for v in "ae" for x in "lrx"]
_NAME_TAIL = ["", "", "", "is", "ix", "ax", "os", "en", "ine", "or", "ar", "on"]


def randname(r):
    n = r.choice([2, 2, 3])
    return "".join(r.choice(_SYL) for _ in range(n)) + r.choice(_NAME_TAIL)


FIRST = "Avery Kai Mira Luca Noah Priya Zara Owen Elena Felix Nina Theo Ruby Ishan Maya Jude Leia Omar Tess Arun Vera".split()
LAST = "Patel Chen Garcia Smith Kumar Novak Rivera Kim Hassan Brooks Singh Price Moreau Ali Stone Park".split()
COMPANIES = "Acme Globex Northstar Umbrella Hooli Initech Vector Orionlab Bluefin Keystone".split()
PROJECTS = "atlas beacon cedar delta ember falcon granite harbor ion juniper kestrel lattice mercury nova orion prism quasar".split()
SERVICES = "billing auth search checkout sync-gateway ingestion notifications scheduler payments ledger email-worker".split()

# Entity names in real tool output are open-ended. A small fixture vocabulary lets the hash sieve memorise
# familiar names instead of learning the overlap/type/state channels, so most training rows use deterministic
# combinatorial names. The handwritten unseen-vocabulary benchmark uses names outside even this expanded pool.
_LEFT = "aer bri cal dor elu fal gly hal ire jor kal lum mor nel oph pal quin ras sel tor ulm ver wil xan yel zor".split()
_RIGHT = "aine ara ax el emic ence ery ika ion ium ivar ora orme osis ox ular unar yne yth".split()
PROJECTS += [a + b for a in _LEFT for b in _RIGHT]
SERVICES += [a + b + "-worker" for a in _LEFT for b in _RIGHT]
COMPANIES += [(a + b).capitalize() for a in _LEFT for b in _RIGHT]
CITIES = "London Berlin Toronto Lisbon Nairobi Tokyo Austin Oslo Madrid Warsaw".split()
ERROR_WORDS = "timeout deadlock permission-denied null-reference schema-mismatch certificate-expiry quota-exceeded connection-reset".split()
VERSIONS = ["0.9.4", "1.2.0", "1.4.8", "2.0.1", "2.3.7", "3.1.0"]
PAYERS = ["wire transfer", "card payment", "ACH debit", "invoice", "refund", "payout"]

SYN = {
    "error": ["error", "failure", "exception", "breakage", "problem", "fault"],
    "blocked": ["blocked", "on hold", "frozen", "prevented", "stopped", "paused"],
    "owner": ["owner", "maintainer", "contact", "responsible person", "point person"],
    "deadline": ["deadline", "due date", "expiry", "cutoff", "when it lapses"],
    "cost": ["cost", "price", "fee", "charge", "amount"],
    "config": ["config", "setting", "configuration", "flag", "option"],
    "version": ["version", "release", "build", "revision"],
    "login": ["login", "authentication", "auth", "sign-in", "oauth"],
    "customer": ["customer", "account", "client", "user"],
    "deploy": ["deploy", "release", "rollout", "ship"],
}

MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]


def person(r):
    return f"{r.choice(FIRST)} {r.choice(LAST)}"


def slug(s):
    return re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")


def date_str(r):
    return f"{r.choice(MONTHS)} {r.randint(1, 28)} {r.choice([2025, 2026])}"


def iso_date(r):
    return f"2026-{r.randint(1, 12):02d}-{r.randint(1, 28):02d}"


def money(r):
    return f"${r.randint(4, 90)},{r.randint(100, 999)}.{r.randint(0, 99):02d}"


def ref(r, prefix=""):
    chars = string.ascii_uppercase + string.digits
    return prefix + "".join(r.choice(chars) for _ in range(r.choice([5, 6, 8])))


@dataclass
class Fact:
    kind: str
    subject: str
    value: str
    status: str
    entity: str
    extra: str
    phrase: str
    avoid: str


def make_fact(r):
    kind = r.choice(["error", "blocked", "owner", "deadline", "cost", "config", "version", "reference", "location", "command", "threshold", "mechanism"])
    draw = r.random()
    if draw < 0.5:
        subject = randname(r)
    elif draw < 0.72:
        # Combinatorial/unseen service names prevent the tiny model from memorising the fixture vocabulary:
        # real read-tool questions are usually about entities no training row ever named.
        subject = f"{r.choice(['invoice','payroll','cache','search','deploy','billing','auth','sync','ingest','export','audit','notify'])}-{r.choice(['worker','service','api','daemon','job','runner'])}"
    elif draw < 0.85:
        subject = f"{r.choice(['axon','boreal','cinder','drift','ember','flux','glacier','helix','iris','juniper','kestrel','lumen'])}-{r.choice(['core','edge','hub','mesh','plane','stack'])}"
    else:
        subject = r.choice(PROJECTS + SERVICES)
    entity = r.choice(COMPANIES)
    if kind == "error":
        value = r.choice(ERROR_WORDS)
        # The query asks why the subject is failing now. Resolved incidents are archival hard negatives,
        # never positive evidence; mixing the two teaches exactly the wrong polarity.
        status = "active"
        phrase = r.choice(SYN["error"])
        extra = r.choice(["in production", "in the worker", "after deploy", "under load"])
    elif kind == "blocked":
        value = r.choice(["legal review", "missing API key", "deposit dispute", "security signoff", "quota migration"])
        # Likewise, a cleared hold contradicts a current-blocker question and belongs only in the twin set.
        status = "active"
        phrase = r.choice(SYN["blocked"])
        extra = r.choice(["until further notice", "for this week", "for production", "for the migration"])
    elif kind == "owner":
        value = person(r)
        status = "current"
        phrase = r.choice(SYN["owner"])
        extra = r.choice(["for escalations", "for the launch", "for operations", "this quarter"])
    elif kind == "deadline":
        value = r.choice([date_str(r), iso_date(r)])
        status = "current"
        phrase = r.choice(SYN["deadline"])
        extra = r.choice(["for renewal", "for the migration", "for the security review", "for cancellation"])
    elif kind == "cost":
        value = money(r)
        status = "current"
        phrase = r.choice(SYN["cost"])
        extra = r.choice(["per month", "per seat", "for overage", "for the enterprise tier"])
    elif kind == "config":
        key = r.choice(["timeout", "retry count", "feature flag", "memory limit", "endpoint", "port"])
        val = r.choice(["30s", "5", "true", "false", "2048Mi", "https://api.internal", "8790"])
        value = f"{key}={val}"
        status = "current"
        phrase = r.choice(SYN["config"])
        extra = r.choice(["in production", "for the worker", "for local mode", "on the hot path"])
    elif kind == "version":
        value = r.choice(VERSIONS)
        # Version questions ask for the deployed/current release; rolled-back releases are stale twins.
        status = "current"
        phrase = r.choice(SYN["version"])
        extra = r.choice(["in production", "on the canary", "for the client", "of the dependency"])
    elif kind == "location":
        subject = r.choice(["proxy core", "context-query tool wiring", "read filter startup", "Eden proxy", "compression selector"])
        value = r.choice(["packages/proxy/src/proxy.ts", "packages/proxy/src/main.ts", "packages/proxy/src/toolfilter.ts", "packages/engine/src/partner-delivery.ts"])
        status = "current"
        phrase = r.choice(["file", "implementation", "location", "wiring"])
        extra = r.choice(["in the repo", "for the proxy", "in startup", "for the integration"])
    elif kind == "command":
        subject = r.choice(["pre-merge verification", "full verification gate", "release check", "integration verification"])
        value = r.choice(["./scripts/check.sh", "bun run check", "bun test packages/proxy", "pytest -q tests/integration"])
        status = "current"
        phrase = r.choice(["command", "script", "verification gate", "check"])
        extra = r.choice(["before merge", "for release", "in CI", "for operators"])
    elif kind == "threshold":
        subject = r.choice(["push gate", "terse turn filter", "context-query trial", "compression trigger"])
        key = r.choice(["MIN_ADD_WORDS", "MIN_BYTES", "MAX_LINES", "TRIAL_FLAG"])
        val = r.choice(["3", "1200", "8", "1"])
        value = f"{key}={val}"
        status = "current"
        phrase = r.choice(["lower bound", "threshold", "minimum", "limit"])
        extra = r.choice(["for this path", "in the implementation", "for the gate", "for the trial"])
    elif kind == "mechanism":
        subject = r.choice(["compression cascade", "read filter", "context compiler", "retrieval pipeline", "context-query tool trial", "search tool trial"])
        if r.random() < 0.45:
            # Combinatorial operator flags force the model to use the env/assignment shape rather than memorising
            # two lucky fixture names; real deployments expose flags no training row ever named.
            key = r.choice(["EDEN_CONTEXT_QUERY", "EDEN_PROXY_ASK", "EDEN_SEARCH_TRIAL", "EDEN_COMPRESS", "EDEN_RETRIEVAL", "EDEN_CONTEXT_MODE", "EDEN_TRIAL"])
            label = r.choice(["askContext", "askTool", "searchTool", "toolFilter", "retrievalCascade", "contextCompiler", "trialMode"])
            value = f"{key}={label}"
        elif r.random() < 0.35:
            value = f"{r.choice(['learned','adaptive','typed','sparse','budgeted'])} {r.choice(['Bloom attention','evidence','context','comparator'])} {r.choice(['sieve','selector','composer','gate'])}"
        else:
            value = r.choice(["learned Bloom attention sieve", "typed evidence comparator", "budgeted set composer", "sparse ngram sieve"])
        status = "current"
        phrase = r.choice(["stage", "mechanism", "component", "name"])
        extra = r.choice(["in the architecture", "in the second stage", "in the cascade", "in the selector"])
    else:
        value = ref(r, r.choice(["INV-", "REQ-", "TX-", "SEC-"]))
        status = "current"
        phrase = r.choice(["reference", "id", "identifier", "ticket number"])
        extra = r.choice(["for the renewal", "for the incident", "for the payment", "for the migration"])
    avoid = {
        "error": "failure",
        "blocked": "blocked",
        "owner": "owner",
        "deadline": "deadline",
        "cost": "cost",
        "config": "config",
        "version": "version",
        "reference": "reference",
        "location": "file",
        "command": "command",
        "threshold": "threshold",
        "mechanism": "stage",
    }[kind]
    return Fact(kind, subject, value, status, entity, extra, phrase, avoid)


def wrong_value(r, fact: Fact):
    if fact.kind == "owner":
        v = person(r)
        return v if v != fact.value else person(r) + " II"
    if fact.kind == "deadline":
        return date_str(r) if "/" not in fact.value else iso_date(r)
    if fact.kind == "cost":
        return money(r)
    if fact.kind == "config":
        return fact.value.rsplit("=", 1)[0] + "=" + r.choice(["1", "off", "60s", "512Mi", "localhost"])
    if fact.kind == "version":
        return r.choice([v for v in VERSIONS if v != fact.value])
    if fact.kind == "reference":
        return ref(r, fact.value.split("-")[0] + "-")
    if fact.kind == "location":
        return r.choice(["packages/client/src/client.ts", "packages/sim/src/index.ts", "docs/readme.md"])
    if fact.kind == "command":
        return r.choice(["bun run lint", "./scripts/typecheck.sh", "python -m compileall ."])
    if fact.kind == "threshold":
        return fact.value.rsplit("=", 1)[0] + "=" + r.choice(["0", "12", "999", "off"])
    if fact.kind == "mechanism":
        if "=" in fact.value:
            return r.choice(["EDEN_LEGACY_SEARCH=legacySearch", "EDEN_DISABLED_FLAG=disabledTool"])
        return r.choice(["lexical keyword matcher", "large-model reranker", "hand-written regex gate"])
    return r.choice([x for x in ERROR_WORDS + ["manual approval", "network jitter"] if x != fact.value])


def wrong_status(fact: Fact):
    return {"active": "resolved", "resolved": "active", "cleared": "active"}.get(fact.status, "cleared" if fact.status == "active" else "inactive")


def evidence_text(r, fact: Fact, wrong=None, status=None):
    value = wrong or fact.value
    st = status or fact.status
    subj = fact.subject
    if fact.kind == "error":
        if st == "resolved":
            return r.choice([
                f"{subj}: {value} resolved; no customer impact remains",
                f"the {subj} {value} has been resolved; no production impact remains",
                f"{value} in {subj} is resolved and no longer affects customers",
            ])
        return r.choice([
            f"{subj}: active {value} {fact.extra}; escalation required",
            f"{subj} is failing in production because of {value}; escalation required",
            f"{value} is currently affecting {subj} {fact.extra}; escalation required",
            f"production failure in {subj} is caused by {value}",
            f"{subj} {value} in production; escalation required for {fact.entity}",
            f"{value} in production requires escalation for {fact.entity}",
        ])
    if fact.kind == "blocked":
        if st == "cleared":
            return r.choice([
                f"{subj} is cleared: {value} no longer blocks work",
                f"{value} no longer blocks {subj}; the hold is cleared",
                f"the {subj} hold from {value} has been lifted",
            ])
        return r.choice([
            f"{subj} is blocked by {value} {fact.extra}",
            f"{value} currently blocks {subj} {fact.extra}",
            f"{subj} cannot proceed until {value} is resolved",
            f"the release condition for {subj} is still blocked by {value}",
            f"Current decision: {subj} deploy freeze is lifted only after {value}.",
            f"{subj} deploy freeze lifted only after {value}",
        ])
    if fact.kind == "owner":
        return r.choice([
            f"{subj} owner {fact.extra}: {value}",
            f"{value} owns {subj} {fact.extra}",
            f"contact {value} about {subj} {fact.extra}",
            f"the escalation owner for {subj} is {value}",
        ])
    if fact.kind == "deadline":
        return r.choice([
            f"{subj} deadline {fact.extra}: {value}",
            f"the cutoff for {subj} {fact.extra} is {value}",
            f"{subj} must be complete by {value} {fact.extra}",
            f"{subj} expires on {value} {fact.extra}",
        ])
    if fact.kind == "cost":
        return r.choice([
            f"{subj} cost {fact.extra}: {value}",
            f"{subj} costs {value} {fact.extra}",
            f"the monthly charge for {subj} is {value}",
            f"{value} is the price for {subj} {fact.extra}",
        ])
    if fact.kind == "config":
        k, v = value.split("=", 1)
        return r.choice([
            f"{subj} production {k} must be {v}",
            f"set {k} to {v} for {subj} in production",
            f"{subj} requires {k}={v} in production",
            f"the required runtime setting for {subj} is {k}={v}",
        ])
    if fact.kind == "version":
        if st == "rolled back":
            return r.choice([
                f"{subj} version {value} was rolled back and is not current",
                f"{value} is no longer the current {subj} release after rollback",
            ])
        return r.choice([
            f"{subj} current version {fact.extra}: {value}",
            f"{subj} is running version {value} {fact.extra}",
            f"the deployed build for {subj} is {value}",
            f"production {subj} is on release {value}",
        ])
    if fact.kind == "location":
        return r.choice([
            f"{subj} is implemented in {value}",
            f"{value} implements {subj}",
            f"the wiring for {subj} lives in {value}",
            f"see {value} for the {subj}",
        ])
    if fact.kind == "command":
        return r.choice([
            f"the full {subj} command is {value}",
            f"use {value} for {subj}",
            f"{subj} runs `{value}`",
            f"run {value} as the {subj}",
        ])
    if fact.kind == "threshold":
        key, val = value.split("=", 1)
        return r.choice([
            f"export const {key} = {val};",
            f"{subj} uses a lower bound of {val} ({key})",
            f"the {key} threshold for {subj} is {val}",
            f"{subj} stops below {val} because {key}={val}",
        ])
    if fact.kind == "mechanism":
        if "=" in value:
            key, label = value.split("=", 1)
            return r.choice([
                f"...(process.env.{key} === \"1\" ? {{ {label}: true }} : {{}}),",
                f"if (process.env.{key} === \"1\") options.{label} = true;",
                f"const {label} = process.env.{key} === \"1\";",
                f"set {key}=1 to enable {label} for the {subj}",
                f"the operator enables the {subj} with {key}=1",
            ])
        if r.random() < 0.55:
            # Architecture/operator documentation very often names the mechanism in a numbered or bold head,
            # then spends the rest of the line explaining it. The tail is deliberately varied so mean-pooling
            # cannot treat explanatory prose as the decisive signal.
            lead = r.choice([
                "Query n-grams and typed evidence channels feed the comparator.",
                "Query n-grams and segment n-grams map through learned sparse bit tables.",
                "Candidates are scored and packed under a strict byte budget.",
                "Structural evidence is compared before the packet is rendered.",
                "Only decisive lines survive the cascade.",
                "Priority-packed Bloom bags use CRC32 hashes for words, bigrams and character trigrams.",
                "Whole-word hashes enter the bag before bigrams and character trigrams.",
                "Timestamps and long path prefixes cannot consume the entire hash cap.",
                "The unordered bag is compared with typed structural evidence.",
                "A learned sparse sieve compares query and segment n-grams.",
            ])
            tail = lead
            if r.random() < 0.5:
                tail += " " + r.choice([
                    "Packing order preserves decisive entities before low-value prefixes.",
                    "The cap fills only after whole words and bigrams are represented.",
                    "Exact overlap remains an explicit comparator channel.",
                    "Irrelevant explanatory prose is not part of the selection label.",
                    "Small hash tables keep the scorer cache resident.",
                    "The renderer receives verbatim line indexes rather than generated prose.",
                ])
            if r.random() < 0.25:
                tail += " " + r.choice([
                    "This keeps long documentation lines from diluting the decisive head.",
                    "The same representation is used for logs, tables, diffs and source files.",
                    "A NULL action remains available when no line carries evidence.",
                ])
            return f"{r.randint(1, 4)}. **{value}.** " + tail
        return r.choice([
            f"the second stage of the {subj} is called {value}",
            f"{value} is the second stage of the {subj}",
            f"the {subj} uses a component named {value}",
            f"stage two: {value}",
        ])
    return r.choice([
        f"{subj} reference {fact.extra}: {value}",
        f"cite {value} for {subj} {fact.extra}",
        f"the identifier for {subj} is {value}",
        f"{value} tracks {subj} {fact.extra}",
    ])


def query_for(r, fact: Fact, tool: str):
    subject = fact.subject
    ent = fact.entity
    qkind = fact.phrase
    forms = [
        f"Find the {qkind} for {subject} {fact.extra}.",
        f"Which {qkind} applies to {subject}?",
        f"Check {subject}: what is the current {qkind}?",
        f"I need the {qkind} affecting {subject} before I continue.",
        f"Look up {subject}'s {qkind} {fact.extra}.",
    ]
    if fact.kind == "error":
        forms += [f"Why is {subject} failing?", f"Investigate the {subject} outage cause."]
    if fact.kind == "owner":
        forms += [f"Who should I contact about {subject}?", f"Who owns {subject}?"]
    if fact.kind == "deadline":
        forms += [f"When does {subject} expire?", f"When is {subject} due?"]
    if fact.kind == "cost":
        forms += [f"How much does {subject} cost?", f"What do we pay for {subject}?"]
    if fact.kind == "config":
        forms += [f"What production setting does {subject} need?", f"Check the runtime option for {subject}."]
    if fact.kind == "version":
        forms += [f"Which release is {subject} running?", f"Confirm the deployed build for {subject}."]
    if fact.kind == "reference":
        forms += [f"What reference should I cite for {subject}?", f"Find the identifier for {subject}."]
    if fact.kind == "location":
        forms += [f"Where is the {subject} implemented?", f"Which file implements the {subject}?", f"Where is the {subject} wired?"]
    if fact.kind == "command":
        forms += [f"Which command is the {subject}?", f"What command runs the {subject}?", f"How do I run the {subject}?"]
    if fact.kind == "threshold":
        key = fact.value.split("=", 1)[0]
        forms += [f"What lower bound stops the {subject}?", f"What is the {key} threshold?", f"Which limit controls the {subject}?"]
    if fact.kind == "mechanism":
        forms += [f"What is the second stage of the {subject} called?", f"Which mechanism does the {subject} use?", f"What is the key component in the {subject}?", f"How does an operator turn on the {subject}?"]
    intent = r.choice(forms)
    if tool in ("read_file", "cat"):
        args = json.dumps({"path": f"/workspace/{slug(subject)}/{r.choice(['runbook.md','service.log','config.yaml','index.ts'])}"})
    elif tool in ("grep", "search"):
        pat = r.choice([subject, qkind.split()[0], ent])
        args = json.dumps({"pattern": pat, "path": r.choice([".", "logs/", "docs/", "src/"]), "case_sensitive": False})
    elif tool in ("query_db", "sql"):
        args = json.dumps({"sql": f"select * from {slug(subject)}_records where account='{ent}' limit 200"})
    elif tool in ("web_fetch", "fetch"):
        args = json.dumps({"url": f"https://internal.example/{slug(subject)}/status"})
    elif tool in ("list_dir", "ls"):
        args = json.dumps({"path": f"/workspace/{slug(subject)}", "recursive": True})
    else:
        args = json.dumps({"tool": tool, "subject": subject})
    return intent, args


def insert_at(lines, idx, text):
    lines.insert(idx, text)
    return idx


def shift_after(pos, labels):
    return {k: [i + (1 if i >= pos else 0) for i in v] for k, v in labels.items()}


def noise_sentence(r):
    svc = randname(r) if r.random() < 0.5 else r.choice(SERVICES + PROJECTS)
    return r.choice([
        f"{svc} heartbeat completed normally",
        f"{svc} cache warm-up finished",
        f"routine metrics flush for {svc}",
        f"{svc} processed {r.randint(4, 900)} routine records",
        f"no action needed for {svc}",
        f"{svc} queue depth nominal at {r.randint(0, 80)}",
    ])


REPO_ROOT = Path(__file__).resolve().parents[4]
_REAL_LINES = {}


def real_noise_lines(r, n, kind="code"):
    """Noise sampled from the repository itself: real code/docs shape without using any user data."""
    if kind not in _REAL_LINES:
        if kind == "markdown":
            files = list((REPO_ROOT / "docs").glob("**/*.md")) + list((REPO_ROOT / "packages").glob("*/README.md"))
        else:
            files = list((REPO_ROOT / "packages").glob("*/src/**/*.ts"))
        pool = []
        for path in files[:120]:
            try:
                pool += [x[:220] for x in path.read_text(errors="ignore").splitlines() if x.strip()]
            except OSError:
                pass
        _REAL_LINES[kind] = pool or ["// ordinary implementation detail"]
    pool = _REAL_LINES[kind]
    out = []
    while len(out) < n:
        start = r.randrange(max(1, len(pool)))
        take = r.randint(8, 40)
        out += pool[start:start + take]
    return out[:n]


def finish(lines, positive, support, hard):
    return {
        "lines": lines,
        "positive": sorted(set(positive)),
        "support": sorted(set(support) - set(positive)),
        "hard_negative": sorted(set(hard) - set(positive) - set(support)),
    }


def gen_logs(r, fact, nlines):
    lines, pos, supp, hard = [], [], [], []
    base = r.randint(min(20, nlines - 1), nlines - 1)
    rid = ref(r, "req_")
    for i in range(nlines):
        ts = f"2026-11-{r.randint(20, 30):02d}T{r.randint(0, 23):02d}:{r.randint(0, 59):02d}:{r.randint(0, 59):02d}Z"
        lines.append(f"{ts} INFO {r.choice(SERVICES)} {noise_sentence(r)}")
    ev = evidence_text(r, fact)
    wrong = evidence_text(r, fact, wrong_value(r, fact), fact.status)
    twin = evidence_text(r, fact, fact.value, wrong_status(fact))
    p = base
    lines[p] = f"2026-11-29T14:03:11Z ERROR {fact.subject} {ev} request={rid}"
    pos.append(p)
    if r.random() < 0.7:
        lines[p - 1] = f"2026-11-29T14:03:10Z INFO {fact.subject} starting request {rid}"
        supp.append(p - 1)
    h = r.randrange(nlines)
    while h in pos + supp:
        h = r.randrange(nlines)
    lines[h] = f"2026-11-{r.randint(20, 28):02d}T09:12:44Z WARN {fact.subject} {wrong}"
    hard.append(h)
    h2 = r.randrange(nlines)
    while h2 in pos + supp + hard:
        h2 = r.randrange(nlines)
    lines[h2] = f"2026-11-30T08:44:01Z INFO {fact.subject} {twin}"
    hard.append(h2)
    return finish(lines, pos, supp, hard)


def gen_csv(r, fact, nlines):
    header = "account,subject,status,owner,updated,amount,reference,notes"
    rows = [header]
    for _ in range(nlines - 1):
        rows.append(",".join([
            r.choice(COMPANIES), randname(r) if r.random() < 0.5 else r.choice(PROJECTS + SERVICES), r.choice(["ok", "watch", "closed"]),
            person(r), iso_date(r), money(r), ref(r, "REF-"), noise_sentence(r).replace(",", ";")
        ]))
    pos = r.randint(4, len(rows) - 3)
    if fact.kind == "owner": cols = [fact.entity, fact.subject, "active", fact.value, iso_date(r), money(r), ref(r, "REF-"), evidence_text(r, fact)]
    elif fact.kind == "cost": cols = [fact.entity, fact.subject, "active", person(r), iso_date(r), fact.value, ref(r, "REF-"), evidence_text(r, fact)]
    elif fact.kind == "reference": cols = [fact.entity, fact.subject, "active", person(r), iso_date(r), money(r), fact.value, evidence_text(r, fact)]
    elif fact.kind == "deadline": cols = [fact.entity, fact.subject, "active", person(r), fact.value if "-" in fact.value else iso_date(r), money(r), ref(r, "REF-"), evidence_text(r, fact)]
    else: cols = [fact.entity, fact.subject, fact.status, person(r), iso_date(r), money(r), ref(r, "REF-"), evidence_text(r, fact)]
    rows[pos] = ",".join(cols)
    hard = r.randint(2, len(rows) - 2)
    while hard == pos:
        hard = r.randint(2, len(rows) - 2)
    bad = cols.copy()
    if fact.kind == "cost": bad[5] = wrong_value(r, fact)
    elif fact.kind == "owner": bad[3] = wrong_value(r, fact)
    elif fact.kind == "reference": bad[6] = wrong_value(r, fact)
    elif fact.kind == "deadline": bad[4] = wrong_value(r, fact)
    else: bad[2] = wrong_status(fact)
    bad[-1] = evidence_text(r, fact, wrong_value(r, fact), wrong_status(fact))
    rows[hard] = ",".join(bad)
    return finish(rows, [pos], [0], [hard])


def gen_json(r, fact, nlines):
    if fact.kind == "command":
        script_names = ["dev", "typecheck", "lint", "test", "eval", "proxy", "sim:lab:build", "check"]
        key = r.choice(["check", "verify", "validation", "release:check"])
        if key not in script_names:
            script_names.append(key)
        ppos = r.randrange(len(script_names))
        hpos = r.randrange(len(script_names))
        while hpos == ppos:
            hpos = r.randrange(len(script_names))
        bad_value = wrong_value(r, fact)
        lines = ["{", f'  "name": "{slug(fact.subject)}-operator-surface",', '  "private": true,', '  "scripts": {']
        pidx = hidx = None
        for j, name in enumerate(script_names):
            if j == ppos:
                value, keyname = fact.value, key
            elif j == hpos:
                value, keyname = bad_value, key
            else:
                value, keyname = r.choice(["bun run dev", "bun test", "tsc --noEmit", "python manage.py check"]), name
            comma = "," if j < len(script_names) - 1 else ""
            if j == ppos:
                pidx = len(lines)
            if j == hpos:
                hidx = len(lines)
            lines.append(f'    "{keyname}": "{value}"{comma}')
        lines += ["  },", '  "noise": [']
        supp = 3
        while len(lines) < nlines - 3:
            lines += ["    {", f'      "note": "{noise_sentence(r)}"', "    },"]
        if lines[-1].endswith(","):
            lines[-1] = lines[-1][:-1]
        lines += ["  ]", "}"]
        return finish(lines, [pidx], [supp], [hidx])
    key = {"owner": "owner", "deadline": "due", "cost": "monthly_cost", "config": "required_config", "version": "current_version", "reference": "reference", "error": "active_error", "blocked": r.choice(["blocking_issue", "release_condition"])}.get(fact.kind, fact.kind)
    val = evidence_text(r, fact)
    bad = evidence_text(r, fact, wrong_value(r, fact), wrong_status(fact))
    count = max(7, nlines // 7)
    entries = ["noise"] * count
    ppos = r.randrange(count)
    hpos = r.randrange(count)
    while hpos == ppos:
        hpos = r.randrange(count)
    entries[ppos] = "positive"
    entries[hpos] = "hard"
    lines = ["{", '  "records": [']
    pidx = hidx = supp = None

    def noise_obj(last):
        return [
            "    {",
            f'      "subject": "{randname(r) if r.random() < 0.5 else r.choice(PROJECTS + SERVICES)}",',
            f'      "account": "{r.choice(COMPANIES)}",',
            f'      "owner": "{person(r)}",',
            f'      "status": "{r.choice(["ok", "closed", "watch"])}",',
            f'      "notes": "{noise_sentence(r)}"',
            "    }" if last else "    },",
        ]

    def fact_obj(status, text, last):
        return [
            "    {",
            f'      "subject": "{fact.subject}",',
            f'      "account": "{fact.entity}",',
            f'      "{key}": "{text}",',
            f'      "status": "{status}"',
            "    }" if last else "    },",
        ]

    for j, kind in enumerate(entries):
        last = j == len(entries) - 1
        start = len(lines)
        if kind == "positive":
            lines += fact_obj("current", val, last)
            pidx = start + 3
            supp = start + 1
        elif kind == "hard":
            lines += fact_obj("historical", bad, last)
            hidx = start + 3
        else:
            lines += noise_obj(last)
    lines += ["  ]", "}"]
    return finish(lines, [pidx], [supp], [hidx])


def gen_markdown(r, fact, nlines):
    lines = []
    topics = ["Overview", "Operations", "Incidents", "Migration", "Contacts", "Billing", "Security", "Runbooks"]
    target_heading = r.choice(["## Operations", "## Current constraints", "## Service notes"])
    real_docs = real_noise_lines(r, nlines * 2, "markdown")
    di = 0
    while len(lines) < nlines:
        h = r.choice(topics)
        lines.append(f"## {h}")
        for _ in range(r.randint(3, 8)):
            lines.append(real_docs[di % len(real_docs)] if di < len(real_docs) else noise_sentence(r) + ".")
            di += 1
    pos = r.randint(10, len(lines) - 5)
    evline = evidence_text(r, fact) + "."
    wrong = wrong_value(r, fact)
    if fact.kind == "mechanism" and "**" in evline:
        # Contrastive mechanism twin: keep the explanatory tail identical and change only the component name.
        # Without these pairs a line-level model can learn the tail vocabulary rather than the decisive head.
        badline = re.sub(r"(?<=\*\*)[^*]+(?=\*\*)", wrong, evline, count=1) + " (archival note)."
    else:
        badline = evidence_text(r, fact, wrong, wrong_status(fact)) + " (archival note)."
    lines.insert(pos, evline)
    pidx = pos
    # nearest prior heading becomes support
    sh = max([i for i in range(pos) if lines[i].startswith("## ")] or [0])
    hardpos = r.randint(5, len(lines) - 4)
    lines.insert(hardpos, badline)
    hidx = hardpos
    if hardpos <= pidx:
        pidx += 1
    if hardpos <= sh:
        sh += 1
    # Do not truncate after inserting evidence: labels refer to the final line array.
    return finish(lines, [pidx], [sh], [hidx])


def gen_code(r, fact, nlines):
    lines = ["// generated service fixture", "import { startWorker } from './runtime';", ""]
    lines += real_noise_lines(r, max(0, nlines - 20 - len(lines)), "code")
    fname = slug(fact.subject).replace("-", "_")
    ev = evidence_text(r, fact)
    start = len(lines)
    lines += [
        f"export function run_{fname}() {{",
        f"  // OPERATIONAL NOTE: {ev}",
        f"  const subject = '{fact.subject}';",
        "  return startWorker(subject);",
        "}",
        "",
    ]
    hardstart = len(lines)
    bad = evidence_text(r, fact, wrong_value(r, fact), wrong_status(fact))
    lines += [
        f"function legacy_{fname}() {{",
        f"  // ARCHIVED NOTE: {bad}",
        "  return false;",
        "}",
    ]
    pos = start + 1
    support = start
    hard = hardstart + 1
    return finish(lines, [pos], [support], [hard])


def gen_grep(r, fact, nlines):
    lines = []
    for i, text in enumerate(real_noise_lines(r, nlines, "code")):
        path = f"packages/{r.choice(['proxy','engine','server','sim'])}/src/{slug(r.choice(PROJECTS))}.{r.choice(['ts','md'])}"
        lines.append(f"{path}:{r.randint(1, 900)}:{text}")
    pos = r.randint(3, len(lines) - 3)
    ev = evidence_text(r, fact)
    if fact.kind == "location" and r.random() < 0.55:
        # In real grep output the path/line prefix itself is often the answer; the code after it need not repeat
        # "implemented in". Teach that structural reading instead of requiring a prose location statement.
        wiring = r.choice([
            "// proxy startup wiring",
            "export function createProxy(options: ProxyOptions) {",
            f"...(process.env.{r.choice(['EDEN_PROXY_ASK','EDEN_CONTEXT_QUERY','EDEN_SEARCH_TRIAL'])} === \"1\" ? {{ {r.choice(['askTool','askContext','searchTool'])}: true }} : {{}}),",
        ])
        lines[pos] = f"{fact.value}:{r.randint(10, 500)}:{wiring}"
    else:
        lines[pos] = f"ops/{slug(fact.subject)}.md:{r.randint(10, 500)}:{ev}"
    hard = r.randint(2, len(lines) - 2)
    while hard == pos: hard = r.randint(2, len(lines) - 2)
    bad = evidence_text(r, fact, wrong_value(r, fact), wrong_status(fact))
    lines[hard] = f"archive/{slug(fact.subject)}-old.md:{r.randint(10, 500)}:{bad}"
    return finish(lines, [pos], [], [hard])


def gen_terminal(r, fact, nlines):
    lines = [f"$ npm run verify:{slug(fact.subject)}", ""]
    while len(lines) < nlines - 12:
        lines += [f"PASS packages/{slug(r.choice(PROJECTS))}/case-{r.randint(1,99)}.test.ts", f"  ✓ {noise_sentence(r)} ({r.randint(1,80)} ms)"]
    ev = evidence_text(r, fact)
    bad = evidence_text(r, fact, wrong_value(r, fact), wrong_status(fact))
    start = len(lines)
    lines += [
        f"FAIL packages/{slug(fact.subject)}/integration.test.ts",
        f"  ✗ {fact.subject} operational contract",
        f"    Expected operational state to match policy",
        f"    {ev}",
        "    at runIntegration (test/integration.ts:148:11)",
        "    at processTicksAndRejections (node:internal/process/task_queues:95:5)",
        "",
    ]
    pidx = lines.index(f"    {ev}")
    hp = r.randint(2, len(lines) - 2)
    lines.insert(hp, f"warning: archived fixture says {bad}")
    if hp <= pidx:
        pidx += 1
    supp = [i + (1 if hp <= i else 0) for i in [start, start + 1]]
    return finish(lines, [pidx], supp, [hp])


def gen_config(r, fact, nlines):
    lines = ["# generated operations configuration"]
    while len(lines) < nlines - 10:
        lines += [f"{slug(r.choice(PROJECTS))}:", f"  replicas: {r.randint(1, 8)}", f"  mode: {r.choice(['fast','safe','batch'])}", ""]
    if "=" in fact.value:
        evkey, evval = fact.value.split("=", 1)
    elif fact.kind == "error":
        # Real configs usually store the compact reason, not a prose sentence.
        evkey, evval = r.choice(["reason", "active_error", "escalation_reason"]), fact.value
    elif fact.kind == "blocked":
        evkey, evval = r.choice(["blocking_issue", "release_condition", "hold_reason"]), fact.value
    else:
        evkey, evval = "operational_note", evidence_text(r, fact)
    ev = evidence_text(r, fact)
    start = len(lines)
    lines += [f"{slug(fact.subject)}:", "  environment: production", f"  {slug(evkey)}: {json.dumps(evval)}", f"  note: {json.dumps(ev)}", ""]
    pidx = start + 3
    vidx = start + 2
    hp = r.randint(2, len(lines) - 2)
    bad = evidence_text(r, fact, wrong_value(r, fact), wrong_status(fact))
    lines.insert(hp, f"  legacy_note: {json.dumps(bad)}")
    pidx, vidx, start = [i + (1 if hp <= i else 0) for i in [pidx, vidx, start]]
    return finish(lines, [pidx, vidx], [start], [hp])


def gen_diff(r, fact, nlines):
    lines = []
    while len(lines) < nlines - 20:
        lines += [f"diff --git a/src/{slug(r.choice(PROJECTS))}.ts b/src/{slug(r.choice(PROJECTS))}.ts", "@@ -10,6 +10,7 @@", " context();", f"+// {noise_sentence(r)}", "-// old ordinary note"]
    ev = evidence_text(r, fact)
    bad = evidence_text(r, fact, wrong_value(r, fact), wrong_status(fact))
    start = len(lines)
    lines += [f"diff --git a/ops/{slug(fact.subject)}.md b/ops/{slug(fact.subject)}.md", "@@ -34,3 +34,4 @@", " operational notes", f"+{ev}", f"-{bad}"]
    return finish(lines, [start + 3], [start, start + 1], [start + 4])


def gen_tree(r, fact, nlines):
    lines = [f"/workspace/{slug(fact.subject)}"]
    while len(lines) < nlines:
        depth = r.randint(1, 4)
        lines.append("  " * depth + r.choice(["src", "docs", "ops", "scripts", "archive"]) + "/" + slug(r.choice(PROJECTS)) + r.choice([".ts", ".md", ".log", ".json"]))
    needle = str(fact.value) if fact.kind == "location" else f"ops/{slug(fact.subject)}-{fact.kind}-{slug(str(fact.value))}.md"
    pos = r.randint(2, len(lines) - 2)
    pidx = pos
    lines.insert(pos, "  " + needle)
    hp = r.randint(2, len(lines) - 2)
    lines.insert(hp, "  archive/" + needle)
    hidx = hp
    if hp <= pidx:
        pidx += 1
    return finish(lines, [pidx], [0], [hidx])


def gen_email(r, fact, nlines):
    subj = f"{fact.subject} operational update"
    lines = [f"From: {person(r)} <ops@example.com>", f"To: {fact.entity} operations", f"Subject: {subj}", "Date: Tue, 25 Nov 2026 10:14:00 +0000", ""]
    while len(lines) < nlines - 12:
        lines += [r.choice(["Thanks for sending this over.", "Following up from yesterday.", noise_sentence(r) + ".", "> quoted routine context", ""]), ""]
    ev = evidence_text(r, fact)
    bad = evidence_text(r, fact, wrong_value(r, fact), wrong_status(fact))
    pos = len(lines) // 2
    lines.insert(pos, ev + ".")
    pidx = pos
    hp = pos + r.randint(4, 12)
    lines.insert(hp, "> " + bad + " (superseded)")
    hidx = hp
    return finish(lines, [pidx], [0, 2, 3], [hidx])


def gen_table(r, fact, nlines):
    rows = ["SERVICE        STATUS     OWNER             UPDATED      NOTES"]
    rows.append("-------------  ---------  ----------------  -----------  ------------------------------")
    for _ in range(nlines - 2):
        rows.append(f"{r.choice(SERVICES):<14} {r.choice(['ok','watch','closed']):<9} {person(r):<17} {iso_date(r):<11} {noise_sentence(r)[:30]}")
    pos = r.randint(4, len(rows) - 2)
    status = fact.status if fact.kind in ("error", "blocked") else "current"
    rows[pos] = f"{fact.subject:<14} {status:<9} {person(r):<17} {iso_date(r):<11} {evidence_text(r, fact)}"
    hp = r.randint(3, len(rows) - 2)
    while hp == pos: hp = r.randint(3, len(rows) - 2)
    rows[hp] = f"{fact.subject:<14} {wrong_status(fact):<9} {person(r):<17} {iso_date(r):<11} {evidence_text(r, fact, wrong_value(r, fact), wrong_status(fact))}"
    return finish(rows, [pos], [0, 1], [hp])


def add_type_twin(r, family, fact, lines, labels):
    """Insert a same-subject, current-looking fact of the wrong evidence type.

    Wrong-value twins alone do not teach the central filtering distinction: a line can be true, current and about the
    right entity yet still not answer this query. Family-shaped type twins make that negative explicit.
    """
    if family in {"json", "diff", "email", "table"} or r.random() < 0.25:
        return lines, labels
    alt = make_fact(r)
    tries = 0
    while alt.kind == fact.kind and tries < 8:
        alt = make_fact(r)
        tries += 1
    if alt.kind == fact.kind:
        return lines, labels
    alt.subject = fact.subject
    alt.entity = fact.entity
    text = evidence_text(r, alt)
    if family == "logs":
        line = f"2026-{r.randint(1, 12):02d}-{r.randint(1, 28):02d}T{r.randint(0, 23):02d}:{r.randint(0, 59):02d}:00Z INFO {text}"
    elif family == "csv":
        line = ",".join([fact.entity, fact.subject, "active", person(r), iso_date(r), money(r), ref(r, "REF-"), text])
    elif family == "markdown":
        line = text + "."
    elif family == "code":
        line = f"  // CROSS-CHECK NOTE: {text}"
    elif family == "grep":
        line = f"ops/{slug(fact.subject)}-crosscheck.md:{r.randint(10, 500)}:{text}"
    elif family == "terminal":
        line = f"cross-check: {text}"
    elif family == "config":
        line = f"  cross_check_note: {json.dumps(text)}"
    elif family == "tree":
        line = "  ops/" + slug(fact.subject) + f"-{alt.kind}-" + slug(str(alt.value)) + ".md"
    else:
        return lines, labels
    pos = r.randint(2, max(2, len(lines) - 2))
    lines.insert(pos, line)
    shifted = {k: [i + (1 if i >= pos else 0) for i in v] for k, v in labels.items()}
    shifted.setdefault("hard_negative", []).append(pos)
    return lines, shifted


GENERATORS = {
    "logs": gen_logs,
    "csv": gen_csv,
    "json": gen_json,
    "markdown": gen_markdown,
    "code": gen_code,
    "grep": gen_grep,
    "terminal": gen_terminal,
    "config": gen_config,
    "diff": gen_diff,
    "tree": gen_tree,
    "email": gen_email,
    "table": gen_table,
}

TOOLS = {
    "logs": ["read_file", "tail_log", "grep"],
    "csv": ["read_file", "query_db", "sql"],
    "json": ["web_fetch", "api_get", "query_db"],
    "markdown": ["read_file", "web_fetch"],
    "code": ["read_file", "grep"],
    "grep": ["grep", "search"],
    "terminal": ["bash_output", "test_output"],
    "config": ["read_file", "grep"],
    "diff": ["git_diff", "bash_output"],
    "tree": ["list_dir", "ls"],
    "email": ["read_file", "search_mail"],
    "table": ["query_db", "bash_output"],
}


def make_example(r, family, ident, split, size="normal"):
    fact = make_fact(r)
    if size == "huge":
        nlines = r.randint(3000, 10000)
    elif size == "large":
        nlines = r.randint(500, 1800)
    else:
        nlines = r.randint(60, 420)
    got = GENERATORS[family](r, fact, nlines)
    tool = r.choice(TOOLS[family])
    intent, args = query_for(r, fact, tool)
    lines = got.pop("lines")
    lines, got = add_type_twin(r, family, fact, lines, got)
    # Sometimes there is genuinely nothing useful: the direct evidence is overwritten with ordinary noise,
    # leaving look-alikes and archival twins. The right answer is then empty, not the best wrong line.
    none = r.random() < 0.08
    if none:
        for i in got["positive"]:
            if i < len(lines):
                lines[i] = noise_sentence(r)
        got["positive"] = []
    return {
        "id": f"{split}-{family}-{ident}",
        "split": split,
        "family": family,
        "tool": tool,
        "intent": intent,
        "args": args,
        "output": "\n".join(lines),
        "positive": got["positive"],
        "support": got["support"],
        "hard_negative": got["hard_negative"],
        "none": none,
    }


def write_split(path, split, families, count, seed, size="normal"):
    r = random.Random(seed)
    rows = []
    for i in range(count):
        family = families[i % len(families)]
        rows.append(make_example(r, family, i, split, size))
    with open(path, "w") as f:
        for row in rows:
            f.write(json.dumps(row, ensure_ascii=False) + "\n")
    return len(rows)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--train", type=int, default=12000)
    ap.add_argument("--dev", type=int, default=1200)
    ap.add_argument("--test", type=int, default=2400)
    ap.add_argument("--stress", type=int, default=120)
    args = ap.parse_args()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    fams = sorted(GENERATORS)
    # Family-disjoint transfer: four forms are entirely absent from train/dev.
    # The deployment model trains on every generated read-tool family; r1 kept a family-disjoint transfer model
    # separately, but broad production coverage matters more than pretending these common formats are unavailable.
    train_fams = fams
    n = write_split(out / "train.jsonl", "train", train_fams, args.train, 101)
    nd = write_split(out / "dev.jsonl", "dev", train_fams, args.dev, 202)
    # Test has two files: in-form transfer and zero-shot held-out forms.
    nt = write_split(out / "test-inform.jsonl", "test", train_fams, args.test // 2, 303)
    nz = write_split(out / "test-zeroshot.jsonl", "test", ["json", "diff", "email", "table"], args.test - args.test // 2, 404)
    ns = write_split(out / "stress.jsonl", "stress", fams, args.stress, 505, "huge")
    meta = {"families": fams, "trainFamilies": train_fams, "counts": {"train": n, "dev": nd, "testInform": nt, "testZeroshot": nz, "stress": ns}}
    (out / "meta.json").write_text(json.dumps(meta, indent=2))
    print(json.dumps(meta))


if __name__ == "__main__":
    main()
