"""Copy the skill folders as docs/INSTALL.md describes and check that every link in them resolves."""
from pathlib import Path
import re
import shutil
import tempfile

ROOT = Path(__file__).resolve().parents[1]
LINK = re.compile(r'\]\(<?([^\s)#>?]+)')
MENTION = re.compile(r'(?:\.\./)+[\w-]+/[\w./-]+|(?:[\w-]+/)?(?:scripts|references)/[\w./-]+')


def install(home):
    """Copy every skill folder side by side, as docs/INSTALL.md tells an agent to."""
    for skill in (ROOT / "skills").glob("*/*/SKILL.md"):
        shutil.copytree(skill.parent, home / skill.parent.name)
    return list(home.iterdir())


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
                    if name == "orchestrate" and not (skills[name] / "paseo.md").exists():  # its Paseo part is optional
                        continue
                    target = skills[name] / tail if name in skills else None
                if not target or not target.exists():
                    broken.append((doc, ref))
    if broken:
        raise ValueError("\n".join(f"{doc}: missing {ref}" for doc, ref in broken))
    print(f"{len(paths)} installed skills checked")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as home:
        check(install(Path(home)))
