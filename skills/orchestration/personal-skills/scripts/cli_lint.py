#!/usr/bin/env python3
"""Two-way check between fleet CLIs and skill descriptions, plus a description token budget.

Fails when a fleet CLI (a file in <fleet>/bin/<platform>/, minus helpers and <fleet>/cli-lint.json operatorOnly)
is not named in backticks in any skill description or the fleet's global AGENTS.md, or when a skill description
names a command in backticks that is neither a fleet CLI nor on PATH. Reports description tokens (characters / 4)
against DESCRIPTION_TOKEN_BUDGET for the published skills and cli-lint.json privateBudget for private ones.
--help also runs `<cli> --help` for each fleet CLI on PATH and fails when it exits non-zero.
"""
import argparse, json, os, re, shutil, subprocess, sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[4]
DESCRIPTION_TOKEN_BUDGET = 975  # published skills, set at the 2026-12-15 total; lower it as descriptions shrink
HELPER = re.compile(r"\.(py|cjs|json)$|\.bak|before-|\.old$")
COMMAND = re.compile(r"`([a-z][a-z0-9-]*)[ `]")


def descriptions(root: Path) -> dict:
    out = {}
    for skill in sorted(root.glob("**/SKILL.md")):
        m = re.search(r"^description:\s*(.*)$", skill.read_text(encoding="utf-8"), re.M)
        if m:
            out[skill.parent.name] = m.group(1).strip().strip('"')
    return out


def text_of(path: Path, absent: str = "") -> str:
    try:
        return path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return absent


def fleet_clis(fleet: Path, skip: set) -> set:
    names = {re.sub(r"\.(cmd|exe|ps1|sh)$", "", f.name) for f in (fleet / "bin").glob("*/*")
             if f.is_file() and not HELPER.search(f.name)}
    return names - skip


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--fleet", default=os.environ.get("LOADOUT_FLEET", str(Path.home() / ".config/loadout/fleet")))
    ap.add_argument("--help-check", action="store_true", help="also run <cli> --help for each fleet CLI on PATH")
    ap.add_argument("--no-path", action="store_true", help="skip the on-PATH check (CI: the real fleet's commands are absent)")
    a = ap.parse_args()
    fleet = Path(a.fleet)
    cfg = json.loads(text_of(fleet / "cli-lint.json", "{}"))
    public, private = descriptions(REPO / "skills"), descriptions(fleet / "skills")
    agents = text_of(fleet / "global" / "AGENTS.md")
    clis, text = fleet_clis(fleet, set(cfg.get("operatorOnly", []))), " ".join([*public.values(), *private.values()]) + " "
    named = set(COMMAND.findall(text)) | set(COMMAND.findall(agents + " "))
    problems = [f"fleet CLI `{c}` is named in no skill description or global AGENTS.md" for c in sorted(clis - named)]
    for skill, desc in {**public, **private}.items():
        problems += [f"{skill}: names `{c}`, which is not a fleet CLI and not on PATH"
                     for c in COMMAND.findall(desc + " ") if not a.no_path and c not in clis and not shutil.which(c)]
    if a.help_check:
        for c in sorted(clis):
            if shutil.which(c) and subprocess.run([c, "--help"], capture_output=True, timeout=60).returncode:
                problems.append(f"`{c} --help` exits non-zero")
    for label, descs, budget in (("published", public, DESCRIPTION_TOKEN_BUDGET),
                                 ("private", private, cfg.get("privateBudget"))):
        tokens = sum(len(d) for d in descs.values()) // 4
        print(f"{label} descriptions: {len(descs)} skills, ~{tokens} tokens" + (f" (budget {budget})" if budget else ""))
        if budget and tokens > budget:
            problems.append(f"{label} descriptions ~{tokens} tokens exceed the budget {budget}")
    print(f"fleet CLIs: {len(clis)}, named: {len(clis & named)}")
    for p in problems:
        print("FAIL " + p)
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
