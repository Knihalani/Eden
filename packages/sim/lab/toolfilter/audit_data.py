"""Dataset semantic-polarity audit: catch labels that contradict the question being asked."""
import json
import re
import sys


def audit(path):
    violations = []
    rows = 0
    for raw in open(path):
        row = json.loads(raw)
        rows += 1
        lines = row["output"].splitlines()
        intent = row["intent"].lower()
        for i in row["positive"]:
            if i >= len(lines):
                violations.append((row["id"], i, "positive index out of range"))
                continue
            line = lines[i].lower()
            if re.search(r"\b(failing|outage|breakage)\b", intent) and re.search(
                r"\b(resolved|no longer affects|no production impact|no customer impact)\b", line
            ):
                violations.append((row["id"], i, "resolved incident positive for current-failure query"))
            if re.search(r"\b(blocked|blocking|hold|held|frozen|release condition)\b", intent) and re.search(
                r"\b(cleared|no longer blocks|has been lifted)\b", line
            ):
                violations.append((row["id"], i, "cleared hold positive for current-blocker query"))
            if re.search(r"\b(running|deployed|current version|which release)\b", intent) and re.search(
                r"\b(rolled back|no longer the current)\b", line
            ):
                violations.append((row["id"], i, "rolled-back release positive for current-version query"))
    return rows, violations


def main():
    bad = 0
    for path in sys.argv[1:]:
        rows, violations = audit(path)
        print(path, "rows", rows, "violations", len(violations))
        for item in violations[:12]:
            print(" ", *item)
        bad += len(violations)
    raise SystemExit(1 if bad else 0)


if __name__ == "__main__":
    main()
