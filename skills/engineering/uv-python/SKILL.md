---
name: uv-python
description: "Manage Python dependencies in the project's workflow. Use uv for new projects or on request; never migrate a requirements.txt project just because dependencies changed."
---

# Python dependencies

First identify the project's existing dependency workflow from its committed files and documented commands. Preserve that workflow for existing projects. Prefer [uv](https://docs.astral.sh/uv/) for new projects, and use it for an existing project only when the user requests migration or the scoped task genuinely requires it.

## Workflow

For new projects use `uv init` and `uv add`; commit `pyproject.toml` and `uv.lock`, and ignore `.venv/`. For existing uv projects use the documented setup and update lock/sync after dependency changes. Preserve a non-uv workflow unless migration is requested or necessary to the scoped task; agree its boundary and preserve dependencies. Remove or archive requirements only after the approved migration is committed and the lockfile reproduces the environment. See `uv --help`.

## Rules

- Prefer `uv add <package>` over manual `pyproject.toml` edits in uv-managed projects when possible.
- Run the existing project's required lock and sync/install checks after dependency changes.
- Never commit `.venv/`.
- Do not replace a working existing dependency workflow with uv without an explicit request or a concrete scoped necessity.
