---
name: improve-codebase-architecture
description: "Review architectural simplifications and deeper modules for architecture reviews, codebase audits, \"what can be deleted\" or targeted design improvements."
---

# Improve Codebase Architecture

Review the requested area or start with recurring maintenance friction. A deep module hides substantial behavior behind a small interface. Count everything callers must know, including ordering, errors and configuration. Look for changes that repeatedly span files, pass-through abstractions and tests coupled to implementation. Keep boundaries justified by actual variation or testing needs. File count alone is not evidence.

Lead with the strongest supported change. Cite paths, caller impact, behavior to preserve, tradeoffs and how to verify it. Report no findings if none qualify.

## Audit mode

Use this when the user asks for a codebase audit or what can be deleted. It is read-only: change nothing.

Pass 1, delete first. Challenge anything unnecessary, overly complicated for the current setup, or based on weak assumptions. Prefer deleting over simplifying, simplifying over optimizing, and optimizing over automating. Output a ranked list. For each item give: what it is; evidence (path:line, and the callers or usage checked); what breaks if it goes; how to verify; size; and confidence.

Pass 2, only on what stays. Skip anything pass 1 proposes deleting. Look only for:

1. Defects: inputs or replies that crash, hang or pass silently; errors that are swallowed or logged as something else; checks that are written but never enforced.
2. Security: secrets or personal data in tracked files; tokens handed to processes that do not need them; missing auth, origin or bounds checks; requests that can block a service.
3. The test gate: does the documented test, lint and gate command pass as written, offline, without reading live owner files, and does it run every test?

Propose no features, refactors, new tooling or new tests. An item already recorded in STATUS.html, LESSONS.md or the project backlog gets one line with the reference. Use the same fields per item. End with what was not checked.

The PM adopts or rejects each item with a one-line reason. Adopted items go through the normal review flow.

Review requests authorize findings only. For requested implementation, follow the repository’s delivery and ownership rules and report any verification gaps. This skill does not grant publication, merge, delegation, or destructive-cleanup authority.
