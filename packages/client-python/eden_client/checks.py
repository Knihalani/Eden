"""Which tool calls go through Eden's party check."""

from __future__ import annotations

import re
from typing import Any, Literal, Set, Tuple

#: Eden's own tool. Its answers are Eden's, so they are neither checked nor reported back.
ASK_TOOL = "ask_context"

CheckMode = Literal["acting", "all", "list"]

#: The acting-verb default: a tool whose name carries one of these verbs as a word acts on someone's behalf.
ACTING = re.compile(
    r"(?:^|[_\-.])(send|reply|forward|share|invite|invites|book|schedule|pay|transfer|grant|post|purchase|order"
    r"|create|update|add|respond|deploy)(?=$|[_\-.])",
    re.I,
)


def acting_tool(name: str) -> bool:
    """Whether the tool name carries an acting verb, camelCase split as words."""
    snake = re.sub(r"(?<=[a-z0-9])(?=[A-Z])", "_", name)
    return ACTING.search(snake) is not None


def selected_for_check(name: str, mode: CheckMode, names: Set[str]) -> bool:
    """Whether one non-Eden tool is selected by the adapter's check policy."""
    if not name or name == ASK_TOOL:
        return False
    if mode == "all":
        return True
    if mode == "acting":
        return acting_tool(name)
    return name in names


def check_policy(check_tools: Any) -> Tuple[CheckMode, Set[str]]:
    """The adapters' tool-check policy: omitted means acting verbs, ``"*"`` all, else exact names."""
    if check_tools is None:
        return "acting", set()
    if check_tools == "*":
        return "all", set()
    if isinstance(check_tools, str):
        return "list", {x.strip() for x in check_tools.split(",") if x.strip()}
    return "list", {str(x) for x in check_tools}
