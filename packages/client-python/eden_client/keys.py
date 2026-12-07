"""Injective tuple keys for adapter-local dedupe state."""

import hashlib
from typing import Iterable


def tuple_key(parts: Iterable[str]) -> str:
    """One string exactly encoding a tuple: each field's length, a colon, then the field."""
    return "".join(f"{len(part)}:{part}" for part in parts)


def hash_parts(parts: Iterable[str], chars: int = 32) -> str:
    """Collision-resistant hash of an exact string tuple."""
    return hashlib.sha256(tuple_key(parts).encode("utf-8", "surrogatepass")).hexdigest()[:chars]
