"""Build a small transfer benchmark from real Eden repository outputs plus realistic read-tool fixtures.

Unlike gen_data.py's family-disjoint synthetic benchmark, these cases use real repository files and command-shaped
output where possible. Labels are line indexes of the decisive evidence; hard_negative marks visually similar stale or
wrong answers. The benchmark is regenerated, not hand-maintained, so line numbers track the repository.
"""
import json
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]


def lines_of(path):
    return (ROOT / path).read_text().splitlines()


def find(lines, needle):
    got = [i for i, x in enumerate(lines) if needle in x]
    if not got:
        raise ValueError(f"needle missing: {needle}")
    return got[0]


def row(id, family, tool, intent, args, lines, positive, support=[], hard=[], none=False):
    return {
        "id": id,
        "split": "real",
        "family": family,
        "tool": tool,
        "intent": intent,
        "args": args,
        "output": "\n".join(lines),
        "positive": positive,
        "support": support,
        "hard_negative": hard,
        "none": none,
    }


def noise_lines(prefix, n, width=0):
    return [f"{prefix}{i:0{width}d} routine background detail: worker heartbeat, cache warm-up and ordinary metrics" for i in range(n)]


def main():
    rows = []

    # Real TypeScript reads: the question is deliberately a paraphrase rather than a literal search string.
    main_ts = lines_of("packages/proxy/src/main.ts")
    p = find(main_ts, 'process.env.EDEN_PROXY_ASK === "1"')
    rows.append(row(
        "real-code-ask", "code", "read_file", "How does an operator turn on the context-query tool trial?",
        json.dumps({"path": "packages/proxy/src/main.ts"}), main_ts, [p],
        hard=[find(main_ts, "EDEN_PROXY_SPECULATE")],
    ))

    gate_ts = lines_of("packages/engine/src/turn-gate.ts")
    p = find(gate_ts, "MIN_ADD_WORDS")
    rows.append(row(
        "real-code-stopgap", "code", "read_file", "What lower bound stops terse throwaway turns from opening the push?",
        json.dumps({"path": "packages/engine/src/turn-gate.ts"}), gate_ts, [p],
        hard=[find(gate_ts, "MAXCP =")],
    ))

    pkg = lines_of("package.json")
    p = find(pkg, '"check": "./scripts/check.sh"')
    rows.append(row(
        "real-json-check", "json", "read_file", "Which command is the full pre-merge verification gate?",
        json.dumps({"path": "package.json"}), pkg, [p], hard=[find(pkg, '"check:fast"')],
    ))

    research = lines_of("docs/research/r1-toolfilter.md")
    p = find(research, "Learned Bloom attention sieve")
    rows.append(row(
        "real-markdown-bloom", "markdown", "read_file", "What is the second stage of the compression cascade called?",
        json.dumps({"path": "docs/research/r1-toolfilter.md"}), research, [p],
    ))

    # Real grep output over the repository. The positive is a code site among several look-alike mentions.
    grep = subprocess.run(
        ["grep", "-R", "-n", "EDEN_PROXY_ASK", "packages/proxy/src", "docs"],
        cwd=ROOT,
        text=True,
        capture_output=True,
    ).stdout.splitlines()
    p = find(grep, "packages/proxy/src/main.ts")
    rows.append(row(
        "real-grep-ask", "grep", "grep", "Where is the context-query tool actually wired into proxy startup?",
        json.dumps({"pattern": "EDEN_PROXY_ASK", "path": "packages/proxy/src"}), grep, [p],
    ))

    # Real directory tree shape (bounded and stable enough for a fixture): the answer is one file path.
    tree = subprocess.run(
        ["find", "packages/proxy/src", "-maxdepth", "1", "-type", "f"],
        cwd=ROOT,
        text=True,
        capture_output=True,
    ).stdout.splitlines()
    tree.sort()
    p = find(tree, "packages/proxy/src/proxy.ts")
    rows.append(row(
        "real-tree-proxy", "tree", "list_dir", "Which file implements the OpenAI-compatible proxy core?",
        json.dumps({"path": "packages/proxy/src", "recursive": False}), tree, [p], hard=[find(tree, "proxy.test.ts")],
    ))

    # Realistic operational formats with valid structure and hard twins. These are transfer fixtures rather than
    # training-family copies: different entities, phrasing and layout from gen_data.py.
    csv = ["service,environment,state,owner,updated,notes"] + noise_lines("noise", 90)
    ev = "kestrel,production,current,Mira Chen,2026-11-18,deploy freeze lifted only after security signoff"
    bad = "kestrel,staging,historical,Owen Price,2025-03-12,deploy freeze lifted before security signoff"
    csv[37] = ev
    csv[71] = bad
    rows.append(row(
        "real-csv-signoff", "csv", "query_db", "What release condition applies to kestrel in production?",
        json.dumps({"sql": "select * from service_state where service='kestrel'"}), csv, [37], [0], [71],
    ))

    logs = noise_lines("2026-11-18T09:", 140, 3)
    logs[82] = "2026-11-18T09:42:11Z ERROR invoice-worker quota-exceeded in production; escalation required for Bluefin"
    logs[105] = "2026-11-18T09:43:12Z INFO invoice-worker quota-exceeded resolved in staging rehearsal (archival note)"
    rows.append(row(
        "real-logs-quota", "logs", "read_file", "Why is invoice-worker failing in production?",
        json.dumps({"path": "/var/log/invoice-worker.log"}), logs, [82], [], [105],
    ))

    diff = noise_lines(" context", 110)
    diff[50:53] = [
        "diff --git a/ops/invoice-worker.md b/ops/invoice-worker.md",
        "@@ -18,3 +18,4 @@ release notes",
        " operational constraints",
    ]
    diff[53] = "+invoice-worker quota-exceeded in production requires escalation for Bluefin"
    diff[54] = "-invoice-worker quota-exceeded in staging was resolved during rehearsal"
    rows.append(row(
        "real-diff-quota", "diff", "git_diff", "What production problem now applies to invoice-worker?",
        json.dumps({"tool": "git_diff"}), diff, [53], [50, 51], [54],
    ))

    js = [
        "{", '  "services": [', "    {", '      "name": "kestrel",', '      "state": "current",',
        '      "release_condition": "deploy freeze lifted only after security signoff"', "    },",
        "    {", '      "name": "kestrel",', '      "state": "historical",',
        '      "release_condition": "deploy freeze lifted before security signoff"', "    }", "  ]", "}",
    ]
    rows.append(row(
        "real-json-status", "json", "web_fetch", "Which release condition is active for kestrel?",
        json.dumps({"url": "https://internal.example/kestrel/state"}), js, [5], [3, 4], [10],
    ))

    table = ["SERVICE        STATE       OWNER             UPDATED      NOTES", "-------------  ----------  ----------------  -----------  ------------------------------"]
    table += noise_lines("ordinary", 100)
    table[22] = "kestrel        current    Mira Chen         2026-11-18  deploy freeze lifted only after security signoff"
    table[70] = "kestrel        inactive   Owen Price        2025-03-12  deploy freeze lifted before security signoff"
    rows.append(row(
        "real-table-signoff", "table", "sql", "Who currently owns the kestrel release condition?",
        json.dumps({"sql": "select * from service_state"}), table, [22], [0, 1], [70],
    ))

    email = ["From: Mira Chen <ops@example.com>", "To: Bluefin operations", "Subject: kestrel release state", "Date: Tue, 18 Nov 2026 10:14:00 +0000", ""]
    email += noise_lines("thread", 80)
    email[31] = "Current decision: kestrel deploy freeze is lifted only after security signoff."
    email[58] = "> Earlier draft: kestrel deploy freeze was lifted before security signoff (superseded)"
    rows.append(row(
        "real-email-signoff", "email", "search_mail", "What is the current kestrel release decision?",
        json.dumps({"query": "kestrel release decision"}), email, [31], [0, 2, 3], [58],
    ))

    cfg = ["# operations runtime"] + noise_lines("# ordinary", 100)
    cfg[44] = "invoice-worker:"
    cfg[45] = "  environment: production"
    cfg[46] = "  escalation_required: true"
    cfg[47] = "  reason: quota-exceeded"
    cfg[81] = "  legacy_reason: network-jitter"
    rows.append(row(
        "real-config-quota", "config", "read_file", "What production escalation reason is configured for invoice-worker?",
        json.dumps({"path": "ops/runtime.yaml"}), cfg, [47], [44, 45], [81],
    ))

    term = ["$ bun run verify:invoice-worker"] + noise_lines("PASS case-", 130)
    term[77] = "FAIL packages/invoice-worker/integration.test.ts"
    term[78] = "  ✗ production operational contract"
    term[79] = "    quota-exceeded requires escalation for Bluefin"
    term[100] = "warning: archived fixture says quota-exceeded was resolved in staging"
    rows.append(row(
        "real-terminal-quota", "terminal", "bash_output", "Why did the invoice-worker verification fail?",
        json.dumps({"command": "bun run verify:invoice-worker"}), term, [79], [77, 78], [100],
    ))

    # Explicit nulls: related stale evidence is present, but nothing current answers the question.
    nulls = noise_lines("routine", 120)
    nulls[66] = "kestrel inactive Owen Price 2025-03-12 deploy freeze lifted before security signoff"
    rows.append(row(
        "real-null-stale", "table", "sql", "What is the current kestrel release condition?",
        json.dumps({"sql": "select current service_state"}), nulls, [], [], [66], True,
    ))

    out = ROOT / ".local/toolfilter/data/realbench.jsonl"
    out.parent.mkdir(parents=True, exist_ok=True)
    with out.open("w") as f:
        for r in rows:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")
    print(out, len(rows), "rows")


if __name__ == "__main__":
    main()
