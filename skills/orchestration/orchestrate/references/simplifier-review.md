# Simplifier remit

Only when a simplifier review closes, reset the reviewed `skill/<name>` or `plugin/<name>` in `size-baseline.json` beside `verify_manifest.py` to its total file bytes in the closing `MANIFEST.json`.

Default review runs read-only on the exact PR head on the `review` class, not a web lane. Make this smaller and simpler without breaking it or widening its scope. Preserve existing behavior and refusals, listed or not. Suggest only changes worth making; if none, say so.

Every finding names `file:line` at the exact head and the exact change to make.
