"""Negotiate the languages offered by the hosted MCP surface."""
import re

LANGUAGES = ("en", "es")


def preferred_language(header: str) -> str:
    """Use the highest positive quality, keeping client order for ties."""
    selected, highest = "en", 0.0
    for item in header.lower().split(","):
        tag, _, params = item.strip().partition(";")
        base = tag.strip().split("-", 1)[0]
        if base not in LANGUAGES:
            continue
        quality = 1.0
        if params:
            match = re.fullmatch(r"\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)\s*", params)
            if not match:
                continue
            quality = float(match[1])
        if quality > highest:
            selected, highest = base, quality
    return selected
