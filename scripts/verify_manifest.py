#!/usr/bin/env python3
"""Verify the public skill and plugin manifest against committed Git blobs."""

from __future__ import annotations

import json
from pathlib import Path

from generate_manifest import SCHEMA_VERSION, build, git


def difference(recorded: dict, expected: dict) -> str:
    """The first field where the committed manifest differs from the regenerated one."""
    for key in dict.fromkeys([*expected, *recorded]):
        have, want = recorded.get(key), expected.get(key)
        if have == want:
            continue
        if isinstance(have, list) and isinstance(want, list):
            for old, new in zip(have, want):
                if old != new:
                    return f"{key} entry {new.get('path', new.get('id'))}"
            return f"{key} lists {len(have)} entries, the committed tree has {len(want)}"
        return f"{key} is {have!r}, the committed tree gives {want!r}"
    return ""


def package_sizes(manifest: dict) -> dict[str, int]:
    sizes = {}
    for kind, files in (("skill", "files"), ("plugin", "plugin_files")):
        for entry in manifest[files]:
            key = f"{kind}/{entry[kind]}"
            sizes[key] = sizes.get(key, 0) + entry["bytes"]
    return sizes


def main() -> None:
    """Check the manifest committed at HEAD against HEAD's own committed skill and plugin trees."""
    head = git("rev-parse", "HEAD").decode().strip()
    manifest = json.loads(git("show", f"{head}:MANIFEST.json"))
    if manifest.get("schema_version") != SCHEMA_VERSION or manifest.get("hash_basis") != "git-blob":
        raise SystemExit("Unsupported manifest schema or hash basis")

    detail = difference(manifest, build(head))
    if detail:
        raise SystemExit(f"Manifest differs from the committed trees at {head}: {detail}")
    baseline = json.loads(Path(__file__).with_name("size-baseline.json").read_text())
    for key, size in package_sizes(manifest).items():
        old = baseline.get(key)
        if old and 100 * size >= 120 * old:
            print(f"simplifier due: {key.split('/', 1)[1]} +{100 * (size - old) // old}%")
    skills = {entry["skill"] for entry in manifest["files"]}
    print(f"Verified {len(skills)} skills, {len(manifest['plugins'])} plugins, and "
          f"{len(manifest['files']) + len(manifest['plugin_files'])} committed files at {head}")


if __name__ == "__main__":
    main()
