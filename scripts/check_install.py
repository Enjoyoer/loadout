"""Exercise the three README installs without credentials or existing skills."""
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
PLUGIN = "loadout-skills@loadout"
LINK = re.compile(r'\]\(<?([^\s)#>?]+)')
MENTION = re.compile(r'(?:\.\./)+[\w-]+/[\w./-]+|(?:[\w-]+/)?(?:scripts|references)/[\w./-]+')


def install(client, home):
    def run(*args):
        subprocess.run(args, cwd=home, check=True, timeout=180,
                       env={"HOME": str(home), "PATH": os.environ["PATH"], "CI": "1"})

    if client == "npx":
        run("npx", "-y", "skills@latest", "add", ROOT, "--skill", "*", "-a", "codex", "-y", "--copy")
        return list((home / ".agents/skills").iterdir())
    run(client, "plugin", "marketplace", "add", ROOT)
    run(client, "plugin", "install" if client == "claude" else "add", PLUGIN)
    cache = home / f".{client}/plugins/cache/loadout/loadout-skills"
    bundle, = cache.iterdir()
    manifest = json.loads((bundle / ".claude-plugin/plugin.json").read_text())
    return [bundle / path for path in manifest["skills"]]


def check(paths):
    skills = {path.name: path for path in paths}
    expected = {p.parent.name for p in (ROOT / "skills").glob("*/*/SKILL.md")}
    if skills.keys() != expected:
        raise ValueError(f"unexpected or missing skills: {skills.keys() ^ expected}")
    broken = []
    for skill in paths:
        (skill / "SKILL.md").stat()
        for doc in skill.rglob("*.md"):
            content = doc.read_text()
            for link in LINK.findall(content):
                if not link.startswith("/") and ":" not in link and not (doc.parent / link).exists():
                    broken.append((doc, link))
            for ref in MENTION.findall(content):
                if ref.startswith("../"):
                    target = doc.parent / ref
                elif ref.startswith(("scripts/", "references/")):
                    if ref == "references/local.md":  # optional private fleet overlay
                        continue
                    target = skill / ref
                else:
                    name, tail = ref.split("/", 1)
                    if ref == "latest/scripts/browser-client.mjs":  # Codex's Chrome plugin
                        continue
                    target = skills[name] / tail if name in skills else None
                if not target or not target.exists():
                    broken.append((doc, ref))
    if broken:
        raise ValueError("\n".join(f"{doc}: missing {ref}" for doc, ref in broken))
    print(f"{len(paths)} installed skills checked")


if __name__ == "__main__":
    failed = []
    for client in ("claude", "codex", "npx"):
        print(f"Checking {client}", flush=True)
        with tempfile.TemporaryDirectory() as home:
            try:
                check(install(client, Path(home)))
            except (OSError, ValueError, subprocess.SubprocessError) as error:
                print(error)
                failed.append(client)
    if failed:
        raise SystemExit(f"Failed installs: {failed}")
