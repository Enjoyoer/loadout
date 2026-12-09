"""Read the verified Loadout publication from a Git checkout.

The checkout's HEAD is resolved to one commit once; MANIFEST.json and every file are
read from that commit through one `git cat-file --batch` and checked against the
manifest byte counts and SHA256 before use. Prior published hashes come from every
committed version of MANIFEST.json, in any schema.
"""

from __future__ import annotations

import hashlib
import json
import subprocess
from pathlib import Path
from typing import Optional

import fleet

SCRIPT_DIR = Path(__file__).resolve().parent


class Publication:
    def __init__(self, root: Path):
        self.root = root
        self.commit = self.git("rev-parse", "--verify", "HEAD^{commit}").decode().strip()
        self.manifest = json.loads(self.git("show", f"{self.commit}:MANIFEST.json"))
        if self.manifest.get("schema_version") != 3 or self.manifest.get("hash_basis") != "git-blob":
            raise fleet.FleetError("unsupported manifest schema or hash basis")
        self._prior: Optional[dict] = None
        self._batch: Optional[subprocess.Popen] = None

    def git(self, *args: str) -> bytes:
        try:
            return subprocess.check_output(["git", "-C", str(self.root), *args], stderr=subprocess.PIPE)
        except subprocess.CalledProcessError as error:
            raise fleet.FleetError(f"git {' '.join(args[:2])} failed: {error.stderr.decode().strip()}") from error

    def _stop(self) -> None:
        if self._batch is not None:
            batch, self._batch = self._batch, None
            for pipe in (batch.stdin, batch.stdout):
                try:
                    pipe.close()
                except OSError:
                    pass
            batch.kill()
            batch.wait()

    def _ask(self, spec: str) -> tuple[list, bytes]:
        if self._batch is None or self._batch.poll() is not None:
            self._stop()
            self._batch = subprocess.Popen(["git", "-C", str(self.root), "cat-file", "--batch"],
                                           stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        batch = self._batch
        batch.stdin.write(spec.encode() + b"\n")
        batch.stdin.flush()
        header = batch.stdout.readline().split()
        if not header:
            raise OSError("no answer")
        if len(header) != 3:
            return header, b""
        size = int(header[2])
        data = batch.stdout.read(size)
        if len(data) != size or batch.stdout.read(1) != b"\n":
            raise OSError("short read")
        return header, data

    def read(self, spec: str) -> bytes:
        """One blob (`<rev>:<path>`) through a single long-lived `git cat-file --batch`, not a git per file.
        A batch process that died or broke off is replaced and the request retried once."""
        if "\n" in spec:
            raise fleet.FleetError(f"bad object name: {spec!r}")
        for attempt in (1, 2):
            try:
                header, data = self._ask(spec)
                break
            except (OSError, ValueError) as error:
                self._stop()
                if attempt == 2:
                    raise fleet.FleetError(f"git cat-file failed: {spec}: {error}") from error
        if len(header) != 3:
            raise fleet.FleetError(f"git cat-file failed: {b' '.join(header).decode(errors='replace')}")
        if header[1] != b"blob":
            raise fleet.FleetError(f"git cat-file failed: {spec}: not a blob")
        return data

    def blob(self, entry: dict) -> bytes:
        data = self.read(f"{self.commit}:{entry['path']}")
        if len(data) != entry["bytes"] or hashlib.sha256(data).hexdigest() != entry["sha256"]:
            raise fleet.FleetError(f"committed blob does not match the manifest: {entry['path']}")
        return data

    def prior(self) -> dict:
        """Every SHA256 each path has had in a committed MANIFEST.json."""
        if self._prior is None:
            seen: dict = {}
            for commit in self.git("log", "--format=%H", "--", "MANIFEST.json").decode().split():
                try:
                    old = json.loads(self.read(f"{commit}:MANIFEST.json"))
                except (fleet.FleetError, ValueError):
                    continue
                for entry in old.get("files", []) + old.get("plugin_files", []):
                    seen.setdefault(entry["path"], set()).add(entry["sha256"])
            self._prior = {path: sorted(hashes) for path, hashes in seen.items()}
        return self._prior


def find_checkout(fleet_doc: dict) -> Path:
    """The checkout this script runs from, else the source host's recorded checkout."""
    try:
        top = subprocess.check_output(["git", "-C", str(SCRIPT_DIR), "rev-parse", "--show-toplevel"],
                                      stderr=subprocess.DEVNULL).decode().strip()
        if (Path(top) / "MANIFEST.json").is_file():
            return Path(top)
    except (subprocess.CalledProcessError, OSError):
        pass
    source = next(host for host in fleet_doc["hosts"] if host["name"] == fleet_doc["source_host"])
    checkout = source.get("checkout")
    if checkout and (Path(checkout).expanduser() / "MANIFEST.json").is_file():
        return Path(checkout).expanduser()
    raise fleet.FleetError("no Loadout checkout: run from a checkout or set the source host's checkout")
