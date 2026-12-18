"""Backup retention for a writer that leaves a timestamped backup beside a file it replaced (remote_common.js has the
same rule for the node writers)."""
import re, stat
from datetime import datetime
from pathlib import Path

def prune_backups(file, written, pattern, stamp_format):
    """Keep only the verified backup written by this writer.

    pattern is a regex for the rest of a sibling's name after file's name, matched whole and ASCII-only (\\d is 0-9); its group `stamp` must
    parse with stamp_format. written is never deleted. A sibling
    counts only when lstat finds a regular file, so a symlink is never followed or removed, and a hand-made backup
    under another name (.before-*, .bak-pr*, ...) never matches. Never raises: returns the errors, so a failed prune
    never fails or undoes the write.
    """
    file, errors = Path(file), []
    try:
        saved = file.parent / Path(written).name
        if not stat.S_ISREG(saved.lstat().st_mode): raise ValueError('not a regular backup')
        for entry in file.parent.iterdir():
            name = entry.name
            if name == Path(written).name or not name.startswith(file.name): continue
            m = re.fullmatch(pattern, name[len(file.name):], re.ASCII)
            if not m: continue
            try: datetime.strptime(m["stamp"], stamp_format)
            except ValueError: continue
            try:
                if stat.S_ISREG(entry.lstat().st_mode): entry.unlink()
            except FileNotFoundError: pass
            except OSError as e: errors.append(f"{name}: {e}")
    except Exception as e: errors.append(f"{file.name}: {e}")
    return ["backup prune failed, kept: " + e for e in errors]
