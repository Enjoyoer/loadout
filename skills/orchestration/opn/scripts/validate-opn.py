#!/usr/bin/env python3
"""Run small syntax, link, and scenario-schema checks for OPN."""

from __future__ import annotations

import json
import re
import sys
from collections import Counter
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
DELIVERY = "../orchestrate/delivery-noncode.md"


def read(path: Path, errors: list[str]) -> str:
    if not path.is_file():
        errors.append(f"missing {path.relative_to(ROOT)}")
        return ""
    return path.read_text(encoding="utf-8")


def validate_links(documents: dict[str, str], errors: list[str]) -> None:
    for name, text in documents.items():
        for target in re.findall(r'\]\(([^)#\s]+)(?:#[^)\s]+)?(?:\s+"[^"]+")?\)', text):
            if target.startswith(("http:", "https:", "plugin:", "thread:")):
                continue
            resolved = (ROOT / name).parent / target
            if not resolved.is_file():
                errors.append(f"{name}: broken relative link {target}")


MODEL_MAP_LINK = "](../opc/references/routing.md"
# Outside the map-link line, a canonical catalog label (personal-skills scripts/pi/catalog.py CANONICAL, matched with
# its capital so "haiku" or "magnum opus" stay prose), a model id prefix or xhigh is flagged anywhere. Any other Pi
# thinking level is flagged only as the value of a routing key: a model label, the setting words thinking, effort or
# reasoning, or an identifier key such as thinkingOptionId, reasoning_effort or thinkingLevel, then the level with only
# spaces, quotes, backticks, markdown marks, ":" or "=" between them, or "(set) to" or "at" when the level ends the
# phrase. A level in a compound ("high-priority"), a level before a key ("high effort", "high reasoning") or a key
# followed by another word ("thinking on") is prose.
MODEL_LABELS = ("Opus", "Sonnet", "Fable", "Haiku", "Astra", "Sol", "Terra", "Luna", "Web Extra", "Web Pro")
THINKING_LEVELS = ("off", "minimal", "low", "medium", "high", "xhigh", "max")
# Identifier keys in camelCase, snake_case or kebab-case, also as the tail of a longer identifier.
ROUTING_KEYS = ("thinking option id", "reasoning effort", "thinking", "effort", "reasoning", "model")
_words = lambda terms: r"\b(?:" + "|".join(re.escape(term).replace(r"\ ", r"\s+") for term in terms) + r")\b"
_LABEL = "(?-i:" + _words(MODEL_LABELS) + ")"
_KEY = (r"(?:\b|(?<=[_-])|(?-i:(?<=[a-z])(?=[A-Z])))(?:"
        + "|".join(re.escape(key).replace(r"\ ", "[_-]?") for key in ROUTING_KEYS) + r")(?:[\s_-]?level)?")
_VALUE = r"(?<![\w-])(?:" + "|".join(THINKING_LEVELS) + r")(?![\w-])"
_TO = rf"(?:(?:set\s+)?(?:to|at)\s+[`\"'*]*(?={_VALUE}[`\"'*]*\W*(?:$|[.,;:)]|\s(?:for|on|in)\b)))"
_SETTING = rf"(?:{_LABEL}|{_KEY})[\s\"'`:=*|]+{_TO}?{_VALUE}"
MODEL_TERMS = re.compile(rf"{_SETTING}|\bxhigh\b|{_LABEL}|\b(?:gpt|claude|chatgpt)-", re.IGNORECASE)


def validate_model_free(text: str, errors: list[str]) -> None:
    """Models live in OPC's shared map: the delivery guide names none outside the line that links to it."""
    link_lines = [line for line in text.splitlines() if MODEL_MAP_LINK in line]
    if len(link_lines) != 1:
        errors.append(f"{DELIVERY}: needs exactly one line linking the OPC model map (found {len(link_lines)})")
    for number, line in enumerate(text.splitlines(), 1):
        if MODEL_MAP_LINK not in line and (match := MODEL_TERMS.search(line)):
            errors.append(f"{DELIVERY}:{number}: names a model or thinking level ({match.group(0)}); link the OPC model map instead")


def validate_evals(raw: str, errors: list[str]) -> int:
    if not raw:
        return 0
    try:
        document = json.loads(raw)
    except json.JSONDecodeError as exc:
        errors.append(f"evals.json: {exc}")
        return 0
    if document.get("skill") != "orchestrate":
        errors.append("evals.json: skill must be orchestrate")
    if document.get("skill_path") != "skills/orchestration/orchestrate/delivery-noncode.md":
        errors.append("evals.json: skill_path must point to the repository skill")
    cases = document.get("cases")
    if not isinstance(cases, list):
        errors.append("evals.json: cases must be a list")
        return 0
    ids: list[str] = []
    for index, case in enumerate(cases):
        if not isinstance(case, dict):
            errors.append(f"evals.json: case {index} is not an object")
            continue
        case_id = case.get("id")
        if not isinstance(case_id, str) or not re.fullmatch(r"[a-z0-9-]+", case_id):
            errors.append(f"evals.json: case {index} has invalid id")
            continue
        ids.append(case_id)
        if not isinstance(case.get("prompt"), str) or not case["prompt"].strip():
            errors.append(f"evals.json:{case_id}: missing prompt")
        if not isinstance(case.get("scenario"), dict) or not case["scenario"]:
            errors.append(f"evals.json:{case_id}: missing scenario fixture")
        if not isinstance(case.get("expected"), dict) or not case["expected"]:
            errors.append(f"evals.json:{case_id}: missing expected behavior")
        rubric = case.get("rubric")
        if not isinstance(rubric, list) or not rubric:
            errors.append(f"evals.json:{case_id}: missing behavioral rubric")
        else:
            for item in rubric:
                if not isinstance(item, dict) or not item.get("criterion") or not item.get("observable"):
                    errors.append(f"evals.json:{case_id}: rubric items need criterion and observable")
        if "assert" in case or "must_contain" in case:
            errors.append(f"evals.json:{case_id}: phrase-presence assertion remains")
    duplicates = [item for item, count in Counter(ids).items() if count > 1]
    if duplicates:
        errors.append(f"evals.json: duplicate ids {sorted(duplicates)}")
    return len(cases)


def validate_documents(documents: dict[str, str], evals_raw: str, errors: list[str]) -> int:
    validate_links(documents, errors)
    alias = documents.get("SKILL.md", "")
    if re.findall(r"\]\(([^)]+)\)", alias) != ["../orchestrate/SKILL.md", DELIVERY]:
        errors.append("opn must redirect to orchestrate and its non-code delivery guide")
    if MODEL_TERMS.search(alias):
        errors.append("opn redirect names a model or thinking level")
    validate_model_free(documents.get(DELIVERY, ""), errors)
    return validate_evals(evals_raw, errors)


def main() -> int:
    errors: list[str] = []
    documents = {
        "SKILL.md": read(ROOT / "SKILL.md", errors),
        DELIVERY: read(ROOT / DELIVERY, errors),
        "references/host-adapters.md": read(ROOT / "references" / "host-adapters.md", errors),
    }
    evals = read(ROOT / "evals.json", errors)
    read(ROOT / "agents" / "openai.yaml", errors)  # presence check only
    eval_count = validate_documents(documents, evals, errors)
    if errors:
        print(f"OPN validation failed with {len(errors)} error(s):", file=sys.stderr)
        for error in errors:
            print(f"- {error}", file=sys.stderr)
        return 1
    print(f"OPN structural validation passed ({eval_count} scenario fixtures; behavioral execution not included).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
